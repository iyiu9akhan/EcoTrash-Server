import { Router } from 'express';
import type { PipelineStage, Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import { requireAuth, type AuthDependencies } from '../middleware/auth.js';
import { CollectionRequestModel } from '../models/collection-request.js';
import { PaymentModel } from '../models/payment.js';
import type { UserProfileDocument } from '../models/user-profile.js';
import { REQUEST_STATUSES, type RequestStatus } from '../types/enums.js';

export interface AnalyticsRouterOptions {
  authDependencies: AuthDependencies;
}

const DHAKA_OFFSET = '+06:00';
const DHAKA_TIME_ZONE = 'Asia/Dhaka';

/**
 * Analytics are always derived from MongoDB aggregations over the caller's
 * own records. `from`/`to` are optional Asia/Dhaka calendar days that narrow
 * requests by createdAt and verified payments by paidAt.
 */
const analyticsQuerySchema = z
  .object({
    from: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a YYYY-MM-DD date')
      .optional(),
    to: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a YYYY-MM-DD date')
      .optional(),
  })
  .refine(
    (value) =>
      value.from === undefined || value.to === undefined || value.from <= value.to,
    { message: 'from must be on or before to', path: ['from'] },
  );

export interface AnalyticsRange {
  from?: Date;
  to?: Date;
}

/**
 * Pipeline stages are plain Mongo stage documents. Mongoose's PipelineStage
 * union is far narrower than the server operators used here, so the builders
 * stay JSON-first and are cast once at the aggregate call.
 */
function asPipeline(stages: Record<string, unknown>[]): PipelineStage[] {
  return stages as unknown as PipelineStage[];
}

function dhakaDateKey(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: DHAKA_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((entry) => entry.type === type)?.value ?? '';

  return `${part('year')}-${part('month')}-${part('day')}`;
}

function roundWeight(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Strict Dhaka calendar-day parsing: rejects dates such as 2026-02-31. */
export function parseDhakaDay(value: string, field: 'from' | 'to'): Date {
  const date = new Date(`${value}T00:00:00${DHAKA_OFFSET}`);
  if (Number.isNaN(date.getTime()) || dhakaDateKey(date) !== value) {
    throw new AppError(`${field} must be a valid calendar date`, {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      details: { field },
    });
  }
  return date;
}

export function parseAnalyticsRange(from?: string, to?: string): AnalyticsRange {
  const range: AnalyticsRange = {};
  if (from !== undefined) {
    range.from = parseDhakaDay(from, 'from');
  }
  if (to !== undefined) {
    range.to = new Date(parseDhakaDay(to, 'to').getTime() + 86_400_000 - 1);
  }
  return range;
}

function dateClause(range: AnalyticsRange): Record<string, Date> {
  return {
    ...(range.from ? { $gte: range.from } : {}),
    ...(range.to ? { $lte: range.to } : {}),
  };
}

/**
 * Ownership scoping is derived from the authenticated database profile, never
 * from client input:
 * - CUSTOMER  -> only requests where customerId is the caller
 * - OPERATOR  -> only requests where operatorId is the caller
 * - ADMIN     -> platform-wide
 */
export function buildRequestMatch(
  user: Pick<UserProfileDocument, 'role' | '_id'>,
  range: AnalyticsRange = {},
): Record<string, unknown> {
  const match: Record<string, unknown> = {};
  if (user.role === 'CUSTOMER') {
    match['customerId'] = user._id;
  } else if (user.role === 'OPERATOR') {
    match['operatorId'] = user._id;
  }

  const clause = dateClause(range);
  if (Object.keys(clause).length > 0) {
    match['createdAt'] = clause;
  }

  return match;
}

/**
 * Payments carry the customer but not the operator. For an OPERATOR, join the
 * payment to its collection request and keep it only when that request is
 * assigned to the caller, so revenue is scoped exactly like the request views.
 */
export function paymentScopePrefix(
  user: Pick<UserProfileDocument, 'role' | '_id'>,
): Record<string, unknown>[] {
  if (user.role !== 'OPERATOR') {
    return [];
  }

  return [
    {
      $lookup: {
        from: 'collection_requests',
        let: { requestId: '$collectionRequestId' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$_id', '$$requestId'] },
                  { $eq: ['$operatorId', user._id] },
                ],
              },
            },
          },
          { $project: { _id: 1 } },
        ],
        as: 'scopedRequest',
      },
    },
    { $match: { 'scopedRequest.0': { $exists: true } } },
  ];
}

export function buildPaymentMatch(
  user: Pick<UserProfileDocument, 'role' | '_id'>,
  range: AnalyticsRange = {},
): Record<string, unknown> {
  const match: Record<string, unknown> = { status: 'PAID' };
  if (user.role === 'CUSTOMER') {
    match['customerId'] = user._id;
  }

  const clause = dateClause(range);
  match['paidAt'] = {
    // Only a verified, successful payment has a paidAt timestamp.
    $type: 'date',
    ...clause,
  };

  return match;
}

function collectedItemStages(): Record<string, unknown>[] {
  return [
    { $unwind: '$items' },
    // Actual collected weight only. Estimates are never used for analytics.
    { $match: { 'items.actualWeightKg': { $gt: 0 } } },
  ];
}

export function wasteByCategoryPipeline(
  requestMatch: Record<string, unknown>,
): Record<string, unknown>[] {
  return [
    { $match: requestMatch },
    ...collectedItemStages(),
    {
      $group: {
        _id: '$items.categoryId',
        categoryName: { $first: '$items.categoryName' },
        weightKg: { $sum: '$items.actualWeightKg' },
        requestIds: { $addToSet: '$_id' },
      },
    },
    {
      $project: {
        _id: 0,
        categoryId: '$_id',
        categoryName: { $ifNull: ['$categoryName', 'Unknown category'] },
        weightKg: { $round: ['$weightKg', 3] },
        requestCount: { $size: '$requestIds' },
      },
    },
    { $sort: { weightKg: -1, categoryName: 1 } },
  ];
}

export function recyclingSplitPipeline(
  requestMatch: Record<string, unknown>,
): Record<string, unknown>[] {
  return [
    { $match: requestMatch },
    { $unwind: '$items' },
    {
      $group: {
        _id: null,
        collectedWeightKg: { $sum: { $ifNull: ['$items.actualWeightKg', 0] } },
        recyclableWeightKg: { $sum: { $ifNull: ['$items.recyclableWeightKg', 0] } },
        nonRecyclableWeightKg: { $sum: { $ifNull: ['$items.nonRecyclableWeightKg', 0] } },
      },
    },
    {
      $project: {
        _id: 0,
        collectedWeightKg: { $round: ['$collectedWeightKg', 3] },
        recyclableWeightKg: { $round: ['$recyclableWeightKg', 3] },
        nonRecyclableWeightKg: { $round: ['$nonRecyclableWeightKg', 3] },
        unclassifiedWeightKg: {
          $round: [
            {
              $max: [
                0,
                {
                  $subtract: [
                    '$collectedWeightKg',
                    { $add: ['$recyclableWeightKg', '$nonRecyclableWeightKg'] },
                  ],
                },
              ],
            },
            3,
          ],
        },
      },
    },
  ];
}

export function monthlyCollectionsPipeline(
  requestMatch: Record<string, unknown>,
): Record<string, unknown>[] {
  return [
    { $match: { ...requestMatch, collectedAt: { $type: 'date' } } },
    ...collectedItemStages(),
    {
      $group: {
        _id: {
          $dateToString: {
            format: '%Y-%m',
            date: '$collectedAt',
            timezone: DHAKA_TIME_ZONE,
          },
        },
        weightKg: { $sum: '$items.actualWeightKg' },
        requestIds: { $addToSet: '$_id' },
      },
    },
    {
      $project: {
        _id: 0,
        month: '$_id',
        weightKg: { $round: ['$weightKg', 3] },
        requestCount: { $size: '$requestIds' },
      },
    },
    { $sort: { month: 1 } },
  ];
}

export function monthlyRequestsPipeline(
  requestMatch: Record<string, unknown>,
): Record<string, unknown>[] {
  return [
    { $match: requestMatch },
    {
      $group: {
        _id: {
          $dateToString: {
            format: '%Y-%m',
            date: '$createdAt',
            timezone: DHAKA_TIME_ZONE,
          },
        },
        requestCount: { $sum: 1 },
      },
    },
    {
      $project: {
        _id: 0,
        month: '$_id',
        requestCount: 1,
      },
    },
    { $sort: { month: 1 } },
  ];
}

export function monthlyRevenuePipeline(
  user: Pick<UserProfileDocument, 'role' | '_id'>,
  range: AnalyticsRange = {},
): Record<string, unknown>[] {
  return [
    ...paymentScopePrefix(user),
    { $match: buildPaymentMatch(user, range) },
    {
      $group: {
        _id: {
          $dateToString: {
            format: '%Y-%m',
            date: '$paidAt',
            timezone: DHAKA_TIME_ZONE,
          },
        },
        revenue: { $sum: '$amount' },
        paymentCount: { $sum: 1 },
      },
    },
    {
      $project: {
        _id: 0,
        month: '$_id',
        revenue: { $round: ['$revenue', 2] },
        paymentCount: 1,
      },
    },
    { $sort: { month: 1 } },
  ];
}

export function areaCollectionsPipeline(
  requestMatch: Record<string, unknown>,
): Record<string, unknown>[] {
  return [
    { $match: requestMatch },
    ...collectedItemStages(),
    {
      $group: {
        _id: '$serviceAreaId',
        weightKg: { $sum: '$items.actualWeightKg' },
        requestIds: { $addToSet: '$_id' },
      },
    },
    {
      $lookup: {
        from: 'service_areas',
        localField: '_id',
        foreignField: '_id',
        as: 'serviceArea',
      },
    },
    { $unwind: { path: '$serviceArea', preserveNullAndEmptyArrays: true } },
    {
      $project: {
        _id: 0,
        serviceAreaId: '$_id',
        name: { $ifNull: ['$serviceArea.name', 'Unknown area'] },
        code: { $ifNull: ['$serviceArea.code', ''] },
        weightKg: { $round: ['$weightKg', 3] },
        requestCount: { $size: '$requestIds' },
      },
    },
    { $sort: { weightKg: -1, name: 1 } },
  ];
}

export function centerPerformancePipeline(
  requestMatch: Record<string, unknown>,
): Record<string, unknown>[] {
  return [
    { $match: requestMatch },
    { $unwind: '$items' },
    {
      $match: {
        $or: [
          { 'items.actualWeightKg': { $gt: 0 } },
          { 'items.recyclableWeightKg': { $gt: 0 } },
          { 'items.nonRecyclableWeightKg': { $gt: 0 } },
        ],
      },
    },
    {
      $group: {
        _id: { $ifNull: ['$items.recyclingCenterId', '$recyclingCenterId'] },
        recyclableWeightKg: { $sum: { $ifNull: ['$items.recyclableWeightKg', 0] } },
        nonRecyclableWeightKg: { $sum: { $ifNull: ['$items.nonRecyclableWeightKg', 0] } },
        processedItems: {
          $sum: { $cond: [{ $eq: ['$items.processingStatus', 'PROCESSED'] }, 1, 0] },
        },
        requestIds: { $addToSet: '$_id' },
      },
    },
    {
      $lookup: {
        from: 'recycling_centers',
        localField: '_id',
        foreignField: '_id',
        as: 'center',
      },
    },
    { $unwind: { path: '$center', preserveNullAndEmptyArrays: true } },
    {
      $project: {
        _id: 0,
        centerId: '$_id',
        name: { $ifNull: ['$center.name', 'Unassigned center'] },
        code: { $ifNull: ['$center.code', null] },
        recyclableWeightKg: { $round: ['$recyclableWeightKg', 3] },
        nonRecyclableWeightKg: { $round: ['$nonRecyclableWeightKg', 3] },
        processedItems: 1,
        requestCount: { $size: '$requestIds' },
      },
    },
    { $sort: { recyclableWeightKg: -1, nonRecyclableWeightKg: -1, name: 1 } },
  ];
}

export function statusDistributionPipeline(
  requestMatch: Record<string, unknown>,
): Record<string, unknown>[] {
  return [
    { $match: requestMatch },
    { $group: { _id: '$status', count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
  ];
}

interface CategoryAggregateRow {
  categoryId?: Types.ObjectId | null;
  categoryName?: string;
  weightKg?: number;
  requestCount?: number;
}

interface RecyclingSplitAggregateRow {
  collectedWeightKg?: number;
  recyclableWeightKg?: number;
  nonRecyclableWeightKg?: number;
  unclassifiedWeightKg?: number;
}

interface MonthlyAggregateRow {
  month?: string;
  weightKg?: number;
  revenue?: number;
  requestCount?: number;
  paymentCount?: number;
}

interface AreaAggregateRow {
  serviceAreaId?: Types.ObjectId | null;
  name?: string;
  code?: string;
  weightKg?: number;
  requestCount?: number;
}

interface CenterAggregateRow {
  centerId?: Types.ObjectId | null;
  name?: string;
  code?: string | null;
  recyclableWeightKg?: number;
  nonRecyclableWeightKg?: number;
  processedItems?: number;
  requestCount?: number;
}

interface StatusAggregateRow {
  _id: RequestStatus;
  count: number;
}

function normalizeStatusRows(rows: readonly StatusAggregateRow[]) {
  const counts = new Map(rows.map((row) => [row._id, row.count]));
  return REQUEST_STATUSES.map((status) => ({
    status,
    count: counts.get(status) ?? 0,
  }));
}

export function createAnalyticsRouter({ authDependencies }: AnalyticsRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(authDependencies);

  router.get('/', authenticate, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const filters = analyticsQuerySchema.parse(req.query);
    const range = parseAnalyticsRange(filters.from, filters.to);
    const requestMatch = buildRequestMatch(user, range);

    const [
      categoryRows,
      splitRows,
      monthlyCollectionRows,
      monthlyRequestRows,
      monthlyRevenueRows,
      areaRows,
      centerRows,
      statusRows,
    ] = await Promise.all([
      CollectionRequestModel.aggregate<CategoryAggregateRow>(
        asPipeline(wasteByCategoryPipeline(requestMatch)),
      ),
      CollectionRequestModel.aggregate<RecyclingSplitAggregateRow>(
        asPipeline(recyclingSplitPipeline(requestMatch)),
      ),
      CollectionRequestModel.aggregate<MonthlyAggregateRow>(
        asPipeline(monthlyCollectionsPipeline(requestMatch)),
      ),
      CollectionRequestModel.aggregate<MonthlyAggregateRow>(
        asPipeline(monthlyRequestsPipeline(requestMatch)),
      ),
      PaymentModel.aggregate<MonthlyAggregateRow>(
        asPipeline(monthlyRevenuePipeline(user, range)),
      ),
      CollectionRequestModel.aggregate<AreaAggregateRow>(
        asPipeline(areaCollectionsPipeline(requestMatch)),
      ),
      CollectionRequestModel.aggregate<CenterAggregateRow>(
        asPipeline(centerPerformancePipeline(requestMatch)),
      ),
      CollectionRequestModel.aggregate<StatusAggregateRow>(
        asPipeline(statusDistributionPipeline(requestMatch)),
      ),
    ]);

    const split = splitRows[0] ?? {};
    const collectedWeightKg = roundWeight(split.collectedWeightKg ?? 0);
    const recyclableWeightKg = roundWeight(split.recyclableWeightKg ?? 0);
    const nonRecyclableWeightKg = roundWeight(split.nonRecyclableWeightKg ?? 0);
    const unclassifiedWeightKg = roundWeight(split.unclassifiedWeightKg ?? 0);

    const monthlyRevenue = monthlyRevenueRows.map((row) => ({
      month: row.month ?? '',
      revenue: roundMoney(row.revenue ?? 0),
      paymentCount: row.paymentCount ?? 0,
    }));
    const revenue = roundMoney(monthlyRevenue.reduce((total, row) => total + row.revenue, 0));
    const paymentCount = monthlyRevenue.reduce((total, row) => total + row.paymentCount, 0);

    const statusDistribution = normalizeStatusRows(statusRows);
    const statusCount = (status: RequestStatus): number =>
      statusDistribution.find((entry) => entry.status === status)?.count ?? 0;
    const totalRequests = statusDistribution.reduce((total, entry) => total + entry.count, 0);
    const terminalRequests =
      statusCount('COMPLETED') + statusCount('CANCELLED') + statusCount('REJECTED');

    res.status(200).json({
      analytics: {
        scope: user.role,
        generatedAt: new Date().toISOString(),
        range: { from: filters.from ?? null, to: filters.to ?? null },
        summary: {
          totalRequests,
          activeRequests: totalRequests - terminalRequests,
          completedRequests: statusCount('COMPLETED'),
          awaitingPayment: statusCount('AWAITING_PAYMENT'),
          collectedWeightKg,
          recyclableWeightKg,
          nonRecyclableWeightKg,
          unclassifiedWeightKg,
          revenue,
          paymentCount,
        },
        wasteByCategory: categoryRows.map((row) => ({
          categoryId: row.categoryId ? String(row.categoryId) : null,
          categoryName: row.categoryName ?? 'Unknown category',
          weightKg: roundWeight(row.weightKg ?? 0),
          requestCount: row.requestCount ?? 0,
        })),
        recyclingSplit: {
          collectedWeightKg,
          recyclableWeightKg,
          nonRecyclableWeightKg,
          unclassifiedWeightKg,
        },
        monthlyCollections: monthlyCollectionRows.map((row) => ({
          month: row.month ?? '',
          weightKg: roundWeight(row.weightKg ?? 0),
          requestCount: row.requestCount ?? 0,
        })),
        monthlyRequests: monthlyRequestRows.map((row) => ({
          month: row.month ?? '',
          requestCount: row.requestCount ?? 0,
        })),
        monthlyRevenue,
        areaCollections: areaRows.map((row) => ({
          serviceAreaId: row.serviceAreaId ? String(row.serviceAreaId) : null,
          name: row.name ?? 'Unknown area',
          code: row.code ?? '',
          weightKg: roundWeight(row.weightKg ?? 0),
          requestCount: row.requestCount ?? 0,
        })),
        centerPerformance: centerRows.map((row) => ({
          centerId: row.centerId ? String(row.centerId) : null,
          name: row.name ?? 'Unassigned center',
          code: row.code ?? null,
          recyclableWeightKg: roundWeight(row.recyclableWeightKg ?? 0),
          nonRecyclableWeightKg: roundWeight(row.nonRecyclableWeightKg ?? 0),
          processedItems: row.processedItems ?? 0,
          requestCount: row.requestCount ?? 0,
        })),
        statusDistribution,
      },
    });
  });

  return router;
}
