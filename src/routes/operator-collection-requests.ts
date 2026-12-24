import { Router } from 'express';
import { Types } from 'mongoose';
import type { UpdateQuery } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import { requireAuth, requireRole, type AuthDependencies } from '../middleware/auth.js';
import { CollectionRequestModel } from '../models/collection-request.js';
import type { CollectionRequest } from '../models/collection-request.js';
import { NotificationModel } from '../models/notification.js';
import { RecyclingCenterModel } from '../models/recycling-center.js';
import { ServiceAreaModel } from '../models/service-area.js';
import type { UserProfileDocument } from '../models/user-profile.js';
import type { UploadIntegration } from '../services/cloudinary.js';
import { resolveCompletedUpload } from '../services/upload-intents.js';
import { PROCESSING_STATUSES, REQUEST_STATUSES } from '../types/enums.js';
import {
  buildSort,
  escapeRegExp,
  objectIdSchema,
  paginationMeta,
  parsePagination,
  sortOrderSchema,
  toObjectId,
} from '../utils/validation.js';
import {
  toPublicCollectionRequest,
  type CollectionRequestLike,
} from './collection-requests.js';

export interface OperatorCollectionRequestRouterOptions {
  authDependencies: AuthDependencies;
  uploadIntegration?: UploadIntegration;
}

const DHAKA_OFFSET = '+06:00';
const MAX_SCHEDULE_DAYS_AHEAD = 90;
const MAX_WEIGHT_KG = 100_000;
const WEIGHT_SPLIT_EPSILON = 0.001;

/**
 * Billing guardrails: a captured weight may exceed the customer's estimate
 * generously, but not without bound. The allowance is the larger of ten times
 * the estimate or the estimate plus 25 kg, so small items still have room for
 * normal estimation error while a mistyped or inflated weight cannot silently
 * become an unbounded final bill.
 */
export const MAX_ACTUAL_TO_ESTIMATED_MULTIPLIER = 10;
export const MIN_ACTUAL_WEIGHT_ALLOWANCE_KG = 25;

export function maxActualWeightKg(estimatedWeightKg: number): number {
  return Math.min(
    MAX_WEIGHT_KG,
    Math.max(
      estimatedWeightKg * MAX_ACTUAL_TO_ESTIMATED_MULTIPLIER,
      estimatedWeightKg + MIN_ACTUAL_WEIGHT_ALLOWANCE_KG,
    ),
  );
}

/** Capture is allowed once an ADMIN has approved (and possibly scheduled) the pickup. */
const COLLECTABLE_STATUSES = ['APPROVED', 'SCHEDULED'] as const;
const SCHEDULABLE_STATUS = 'APPROVED';
const ACTIVE_STATUSES = ['APPROVED', 'SCHEDULED', 'COLLECTED', 'AWAITING_PAYMENT'] as const;

const listQuerySchema = z.object({
  status: z.enum(REQUEST_STATUSES).optional(),
  q: z.string().trim().max(120).optional(),
  serviceAreaId: objectIdSchema.optional(),
  sort: z.enum(['createdAt', 'updatedAt', 'scheduledAt', 'preferredDate']).optional(),
  order: sortOrderSchema,
});

const scheduleSchema = z
  .object({
    scheduledDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a YYYY-MM-DD date'),
    scheduledTime: z
      .string()
      .trim()
      .regex(/^\d{2}:\d{2}$/, 'must be a HH:mm time'),
  })
  .strict();

/**
 * Strict on purpose: the saved per-kg price snapshots, line totals and the
 * final fee are server-owned. Sending any of them is a validation error
 * instead of a silently ignored field.
 */
const collectionItemSchema = z
  .object({
    categoryId: objectIdSchema,
    actualWeightKg: z.number().finite().positive().max(MAX_WEIGHT_KG),
  })
  .strict();

const collectionSchema = z
  .object({
    items: z.array(collectionItemSchema).min(1).max(20),
    proofImage: z.string().trim().max(2048).optional(),
    proofImagePublicId: z.string().trim().max(512).optional(),
    collectionNotes: z.string().trim().max(2000).optional(),
    collectedAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const categoryIds = value.items.map((item) => item.categoryId);
    if (new Set(categoryIds).size !== categoryIds.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['items'],
        message: 'Each waste category can only appear once',
      });
    }
  });

const recyclingItemSchema = z
  .object({
    categoryId: objectIdSchema,
    actualWeightKg: z.number().finite().positive().max(MAX_WEIGHT_KG).optional(),
    recyclableWeightKg: z.number().finite().min(0).max(MAX_WEIGHT_KG),
    nonRecyclableWeightKg: z.number().finite().min(0).max(MAX_WEIGHT_KG),
    recyclingCenterId: objectIdSchema.optional(),
    processingNotes: z.string().trim().max(1000).optional(),
    processingStatus: z.enum(PROCESSING_STATUSES),
  })
  .strict();

const recyclingSchema = z
  .object({
    recyclingCenterId: objectIdSchema.optional(),
    items: z.array(recyclingItemSchema).min(1).max(20),
  })
  .strict()
  .superRefine((value, ctx) => {
    const categoryIds = value.items.map((item) => item.categoryId);
    if (new Set(categoryIds).size !== categoryIds.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['items'],
        message: 'Each waste category can only appear once',
      });
    }
  });
function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function roundWeight(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function dhakaDateKey(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((entry) => entry.type === type)?.value ?? '';

  return `${part('year')}-${part('month')}-${part('day')}`;
}

/**
 * Builds an absolute instant from a Dhaka calendar date and wall-clock time.
 * The date/time pair is validated by round-tripping through Asia/Dhaka so
 * invalid values like `2026-02-31` or `24:00` are rejected.
 */
export function parseDhakaSchedule(
  scheduledDate: string,
  scheduledTime: string,
  now: Date = new Date(),
): Date {
  const scheduledAt = new Date(`${scheduledDate}T${scheduledTime}:00${DHAKA_OFFSET}`);

  if (
    Number.isNaN(scheduledAt.getTime()) ||
    dhakaDateKey(scheduledAt) !== scheduledDate ||
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Dhaka',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(scheduledAt) !== scheduledTime
  ) {
    throw new AppError('scheduledDate and scheduledTime must be a valid Dhaka date and time', {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      details: { fields: ['scheduledDate', 'scheduledTime'] },
    });
  }

  if (scheduledAt.getTime() <= now.getTime()) {
    throw new AppError('The scheduled pickup must be in the future', {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      details: { field: 'scheduledAt' },
    });
  }

  if (scheduledAt.getTime() > now.getTime() + MAX_SCHEDULE_DAYS_AHEAD * 86_400_000) {
    throw new AppError(`The scheduled pickup must be within ${MAX_SCHEDULE_DAYS_AHEAD} days`, {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      details: { field: 'scheduledAt' },
    });
  }

  return scheduledAt;
}

interface CustomerSummary {
  profileId: string | null;
  name: string | null;
  email: string | null;
  phone: string | null;
}

function toCustomerSummary(request: CollectionRequestLike): CustomerSummary | null {
  const snapshot = request.customerSnapshot;
  if (!snapshot) {
    return null;
  }

  return {
    profileId: String(snapshot.profileId),
    name: snapshot.name ?? null,
    email: snapshot.email ?? null,
    phone: snapshot.phone ?? null,
  };
}

function operatorExtras(request: CollectionRequestLike) {
  return {
    customer: toCustomerSummary(request),
    operatorId: request.operatorId ? String(request.operatorId) : null,
    approvedAt: request.approvedAt ?? null,
    operatorAssignedAt: request.operatorAssignedAt ?? null,
    canSchedule: request.status === SCHEDULABLE_STATUS,
    canCollect: (COLLECTABLE_STATUSES as readonly string[]).includes(request.status),
    canProcessRecycling: request.status === 'PAID' && request.paymentStatus === 'PAID',
    canComplete:
      request.status === 'PAID' &&
      request.paymentStatus === 'PAID' &&
      request.items.every((item) => item.processingStatus === 'PROCESSED'),
  };
}

async function serializeMany(requests: readonly CollectionRequestLike[]) {
  const areaIds = [...new Set(requests.map((request) => String(request.serviceAreaId)))];
  const centerIds = [
    ...new Set(
      requests
        .map((request) => (request.recyclingCenterId ? String(request.recyclingCenterId) : null))
        .filter((id): id is string => id !== null),
    ),
  ];

  const [areas, centers] = await Promise.all([
    areaIds.length > 0
      ? ServiceAreaModel.find({ _id: { $in: areaIds.map(toObjectId) } })
          .select('name code')
          .lean()
      : Promise.resolve([]),
    centerIds.length > 0
      ? RecyclingCenterModel.find({ _id: { $in: centerIds.map(toObjectId) } })
          .select('name code')
          .lean()
      : Promise.resolve([]),
  ]);

  const areaById = new Map(areas.map((area) => [String(area._id), area]));
  const centerById = new Map(centers.map((center) => [String(center._id), center]));

  return requests.map((request) => {
    const area = areaById.get(String(request.serviceAreaId));
    const center = request.recyclingCenterId
      ? centerById.get(String(request.recyclingCenterId))
      : undefined;

    return {
      ...toPublicCollectionRequest(request, {
        serviceArea: area ? { name: area.name, code: area.code } : null,
        recyclingCenter: center ? { name: center.name, code: center.code } : null,
      }),
      ...operatorExtras(request),
    };
  });
}

async function serializeOne(request: CollectionRequestLike) {
  const [serialized] = await serializeMany([request]);
  return serialized;
}

function requestLabel(request: CollectionRequestLike): string {
  return request.requestNumber ?? String(request._id);
}

async function queueNotification(entry: {
  userId: Types.ObjectId;
  type: string;
  title: string;
  message: string;
  collectionRequestId: Types.ObjectId;
}): Promise<void> {
  // Best effort: a notification failure must never undo a committed
  // lifecycle transition.
  await Promise.allSettled([
    NotificationModel.create({
      userId: entry.userId,
      type: entry.type,
      title: entry.title,
      message: entry.message,
      collectionRequestId: entry.collectionRequestId,
      isRead: false,
    }),
  ]);
}

export function createOperatorCollectionRequestRouter({
  authDependencies,
  uploadIntegration,
}: OperatorCollectionRequestRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(authDependencies);
  const operatorRead = [authenticate, requireRole('OPERATOR', 'ADMIN')] as const;
  const operatorOnly = [authenticate, requireRole('OPERATOR')] as const;

  /** OWNER scope: an OPERATOR can only ever see their own assigned requests. */
  function ownershipFilter(user: UserProfileDocument): Record<string, unknown> {
    return user.role === 'OPERATOR' ? { operatorId: user._id } : {};
  }

  router.get('/summary', ...operatorRead, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const [stats] = await CollectionRequestModel.aggregate([
      { $match: ownershipFilter(user) },
      {
        $group: {
          _id: null,
          totalAssigned: { $sum: 1 },
          approved: { $sum: { $cond: [{ $eq: ['$status', 'APPROVED'] }, 1, 0] } },
          scheduled: { $sum: { $cond: [{ $eq: ['$status', 'SCHEDULED'] }, 1, 0] } },
          collected: { $sum: { $cond: [{ $eq: ['$status', 'COLLECTED'] }, 1, 0] } },
          awaitingPayment: {
            $sum: { $cond: [{ $eq: ['$status', 'AWAITING_PAYMENT'] }, 1, 0] },
          },
          completed: {
            $sum: { $cond: [{ $in: ['$status', ['PAID', 'COMPLETED']] }, 1, 0] },
          },
          activeRequests: {
            $sum: { $cond: [{ $in: ['$status', [...ACTIVE_STATUSES]] }, 1, 0] },
          },
          finalValue: { $sum: { $ifNull: ['$finalAmount', 0] } },
          awaitingPaymentValue: {
            $sum: {
              $cond: [
                { $eq: ['$status', 'AWAITING_PAYMENT'] },
                { $ifNull: ['$finalAmount', 0] },
                0,
              ],
            },
          },
          estimatedValue: { $sum: { $ifNull: ['$estimatedTotal', 0] } },
        },
      },
    ]);

    const summary = (stats ?? {}) as Record<string, number | undefined>;

    res.status(200).json({
      summary: {
        totalAssigned: summary['totalAssigned'] ?? 0,
        approved: summary['approved'] ?? 0,
        scheduled: summary['scheduled'] ?? 0,
        collected: summary['collected'] ?? 0,
        awaitingPayment: summary['awaitingPayment'] ?? 0,
        completed: summary['completed'] ?? 0,
        activeRequests: summary['activeRequests'] ?? 0,
        finalValue: roundMoney(summary['finalValue'] ?? 0),
        awaitingPaymentValue: roundMoney(summary['awaitingPaymentValue'] ?? 0),
        estimatedValue: roundMoney(summary['estimatedValue'] ?? 0),
      },
    });
  });

  router.get('/', ...operatorRead, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const pagination = parsePagination(req.query);
    const filters = listQuerySchema.parse(req.query);
    const query: Record<string, unknown> = ownershipFilter(user);
    if (filters.status !== undefined) {
      query['status'] = filters.status;
    }
    if (filters.serviceAreaId !== undefined) {
      query['serviceAreaId'] = toObjectId(filters.serviceAreaId);
    }
    if (filters.q !== undefined) {
      const pattern = new RegExp(escapeRegExp(filters.q), 'i');
      query['$or'] = [
        { requestNumber: pattern },
        { pickupAddress: pattern },
        { contactPhone: pattern },
        { 'customerSnapshot.name': pattern },
        { 'customerSnapshot.email': pattern },
        { 'customerSnapshot.phone': pattern },
      ];
    }

    const [requests, total] = await Promise.all([
      CollectionRequestModel.find(query)
        .sort(buildSort(filters.sort, filters.order, { createdAt: -1, _id: -1 }))
        .skip(pagination.skip)
        .limit(pagination.limit)
        .lean(),
      CollectionRequestModel.countDocuments(query),
    ]);

    res.status(200).json({
      requests: await serializeMany(requests as unknown as CollectionRequestLike[]),
      pagination: paginationMeta(pagination, total),
    });
  });

  router.get('/:requestId', ...operatorRead, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const requestId = objectIdSchema.parse(req.params['requestId']);
    const request = await CollectionRequestModel.findOne({
      _id: toObjectId(requestId),
      ...ownershipFilter(user),
    }).lean();

    if (!request) {
      // Never reveal that another operator's request exists.
      throw new AppError('Collection request not found', {
        statusCode: 404,
        code: 'COLLECTION_REQUEST_NOT_FOUND',
      });
    }

    res.status(200).json({
      request: await serializeOne(request as unknown as CollectionRequestLike),
    });
  });

  router.post('/:requestId/schedule', ...operatorOnly, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const requestId = objectIdSchema.parse(req.params['requestId']);
    const input = scheduleSchema.parse(req.body);
    const scheduledAt = parseDhakaSchedule(input.scheduledDate, input.scheduledTime);
    const now = new Date();

    const updated = await CollectionRequestModel.findOneAndUpdate(
      {
        _id: toObjectId(requestId),
        operatorId: user._id,
        status: SCHEDULABLE_STATUS,
      },
      {
        $set: { status: 'SCHEDULED', scheduledAt },
        $push: {
          statusHistory: {
            status: 'SCHEDULED',
            changedAt: now,
            note: 'Pickup schedule confirmed by operator',
          },
        },
      },
      { returnDocument: 'after', runValidators: true },
    ).lean();

    if (!updated) {
      const existing = await CollectionRequestModel.findOne({
        _id: toObjectId(requestId),
        operatorId: user._id,
      })
        .select('status')
        .lean();

      if (!existing) {
        throw new AppError('Collection request not found', {
          statusCode: 404,
          code: 'COLLECTION_REQUEST_NOT_FOUND',
        });
      }

      throw new AppError(`This request cannot be scheduled from status ${existing.status}`, {
        statusCode: 409,
        code: 'INVALID_REQUEST_STATUS',
        details: { status: existing.status },
      });
    }

    const scheduled = updated as unknown as CollectionRequestLike;
    await queueNotification({
      userId: scheduled.customerId,
      type: 'REQUEST_SCHEDULED',
      title: 'Pickup scheduled',
      message: `Your pickup request ${requestLabel(scheduled)} was scheduled by the operator.`,
      collectionRequestId: scheduled._id,
    });

    res.status(200).json({ request: await serializeOne(scheduled) });
  });

  /**
   * Captures the real collected weights and moves the request to COLLECTED.
   * The final fee is only calculated when the operator confirms it afterwards
   * (see confirm-final-amount); the operator can never send a price or a fee.
   */
  router.post('/:requestId/collect', ...operatorOnly, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const requestId = objectIdSchema.parse(req.params['requestId']);
    const input = collectionSchema.parse(req.body);

    const request = await CollectionRequestModel.findOne({
      _id: toObjectId(requestId),
      operatorId: user._id,
    });

    if (!request) {
      throw new AppError('Collection request not found', {
        statusCode: 404,
        code: 'COLLECTION_REQUEST_NOT_FOUND',
      });
    }

    if (!(COLLECTABLE_STATUSES as readonly string[]).includes(request.status)) {
      throw new AppError(
        `This request cannot be collected from status ${request.status}`,
        {
          statusCode: 409,
          code: 'INVALID_REQUEST_STATUS',
          details: { status: request.status },
        },
      );
    }

    const itemByCategory = new Map(
      request.items.map((item) => [String(item.categoryId), item]),
    );

    if (
      input.items.length !== request.items.length ||
      input.items.some((item) => !itemByCategory.has(item.categoryId))
    ) {
      throw new AppError(
        'Provide an actual weight for every material on the request, and only those materials',
        { statusCode: 400, code: 'ITEM_MISMATCH' },
      );
    }

    const weights = new Map<string, number>();
    for (const item of input.items) {
      const weight = roundWeight(item.actualWeightKg);
      if (weight <= 0) {
        throw new AppError('Actual weights must be positive numbers', {
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          details: { categoryId: item.categoryId },
        });
      }

      const requestItem = itemByCategory.get(item.categoryId);
      const estimatedWeightKg = requestItem?.estimatedWeightKg ?? 0;
      const maxAllowedWeightKg = maxActualWeightKg(estimatedWeightKg);
      if (weight > maxAllowedWeightKg && request.weightOverride === undefined) {
        throw new AppError(
          `Actual weight for ${requestItem?.categoryName ?? 'this material'} (${weight} kg) is far above the customer's estimate (${estimatedWeightKg} kg). An administrator must approve a weight override before this can be billed.`,
          {
            statusCode: 422,
            code: 'WEIGHT_OUT_OF_BOUNDS',
            details: {
              categoryId: item.categoryId,
              estimatedWeightKg,
              actualWeightKg: weight,
              maxAllowedWeightKg,
            },
          },
        );
      }

      weights.set(item.categoryId, weight);
    }

    const collectedAt = input.collectedAt ? new Date(input.collectedAt) : new Date();
    const now = new Date();

    if (collectedAt.getTime() > now.getTime() + 5 * 60_000) {
      throw new AppError('collectedAt cannot be in the future', {
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        details: { field: 'collectedAt' },
      });
    }

    let proof: { publicId: string; secureUrl: string } | null = null;
    if (input.proofImagePublicId !== undefined || input.proofImage !== undefined) {
      proof = await resolveCompletedUpload({
        ownerId: String(user._id),
        purposes: ['COLLECTION_PROOF_IMAGE'],
        ...(input.proofImagePublicId !== undefined
          ? { publicId: input.proofImagePublicId }
          : {}),
        ...(input.proofImage !== undefined ? { url: input.proofImage } : {}),
        ...(uploadIntegration ? { uploadIntegration } : {}),
      });
    }

    const setFields: Record<string, unknown> = {
      status: 'COLLECTED',
      collectedAt,
      ...(proof
        ? { proofImage: proof.secureUrl, proofImagePublicId: proof.publicId }
        : {}),
      ...(input.collectionNotes !== undefined && input.collectionNotes.length > 0
        ? { collectionNotes: input.collectionNotes }
        : {}),
    };
    const arrayFilters: Record<string, unknown>[] = [];

    request.items.forEach((item, index) => {
      const weight = weights.get(String(item.categoryId));
      if (weight === undefined) {
        return;
      }
      setFields[`items.$[item${index}].actualWeightKg`] = weight;
      arrayFilters.push({ [`item${index}.categoryId`]: item.categoryId });
    });

    const update: UpdateQuery<CollectionRequest> = {
      $set: setFields,
      $push: {
        statusHistory: {
          status: 'COLLECTED',
          changedAt: collectedAt,
          note: request.weightOverride
            ? `Collection captured by operator (weight override: ${request.weightOverride.reason.slice(0, 200)})`
            : 'Collection captured by operator',
        },
      },
    };

    const updated = await CollectionRequestModel.findOneAndUpdate(
      {
        _id: toObjectId(requestId),
        operatorId: user._id,
        status: { $in: COLLECTABLE_STATUSES },
      },
      update,
      { returnDocument: 'after', runValidators: true, arrayFilters },
    ).lean();

    if (!updated) {
      throw new AppError('The request changed while capturing the collection; reload and try again', {
        statusCode: 409,
        code: 'REQUEST_CONFLICT',
      });
    }

    const collected = updated as unknown as CollectionRequestLike;
    await queueNotification({
      userId: collected.customerId,
      type: 'REQUEST_COLLECTED',
      title: 'Collection recorded',
      message: `Request ${requestLabel(collected)} was collected. The operator will confirm the final amount next.`,
      collectionRequestId: collected._id,
    });

    res.status(200).json({ request: await serializeOne(collected) });
  });

  /**
   * Confirms the final amount for a COLLECTED request. The fee is recomputed
   * on the server from the recorded actual weights x the saved unit-price
   * snapshots; the operator can never supply a price or an amount.
   */
  router.post('/:requestId/confirm-final-amount', ...operatorOnly, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const requestId = objectIdSchema.parse(req.params['requestId']);
    z.object({}).strict().parse(req.body ?? {});

    const request = await CollectionRequestModel.findOne({
      _id: toObjectId(requestId),
      operatorId: user._id,
      status: 'COLLECTED',
    });

    if (!request) {
      throw new AppError('Collection request not found', {
        statusCode: 404,
        code: 'COLLECTION_REQUEST_NOT_FOUND',
      });
    }

    if (request.items.some((item) => item.actualWeightKg === undefined || item.actualWeightKg <= 0)) {
      throw new AppError('Actual weights must be recorded before confirming the final amount', {
        statusCode: 409,
        code: 'ACTUAL_WEIGHTS_MISSING',
      });
    }

    const finalAmount = roundMoney(
      request.items.reduce(
        (total, item) => total + (item.actualWeightKg ?? 0) * item.unitPriceAtRequest,
        0,
      ),
    );

    const updated = await CollectionRequestModel.findOneAndUpdate(
      { _id: toObjectId(requestId), operatorId: user._id, status: 'COLLECTED' },
      {
        $set: { status: 'AWAITING_PAYMENT', finalAmount },
        $push: {
          statusHistory: {
            status: 'AWAITING_PAYMENT',
            changedAt: new Date(),
            note: `Final amount confirmed by operator: BDT ${finalAmount}`,
          },
        },
      },
      { returnDocument: 'after', runValidators: true },
    ).lean();

    if (!updated) {
      throw new AppError('The request changed while confirming the final amount; reload and try again', {
        statusCode: 409,
        code: 'REQUEST_CONFLICT',
      });
    }

    const confirmed = updated as unknown as CollectionRequestLike;
    await queueNotification({
      userId: confirmed.customerId,
      type: 'PAYMENT_DUE',
      title: 'Collection complete - payment due',
      message: `Request ${requestLabel(confirmed)} was collected. The final fee is BDT ${finalAmount}; please complete payment.`,
      collectionRequestId: confirmed._id,
    });

    res.status(200).json({ request: await serializeOne(confirmed) });
  });

  /**
   * Records per-category recycling weights, optional active recycling center,
   * processing notes, and processingStatus (PENDING | PROCESSED).
   * Strictly gated to verified PAID requests.
   */
  router.patch('/:requestId/recycling', ...operatorOnly, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const requestId = objectIdSchema.parse(req.params['requestId']);
    const input = recyclingSchema.parse(req.body);

    const request = await CollectionRequestModel.findOne({
      _id: toObjectId(requestId),
      operatorId: user._id,
    });

    if (!request) {
      throw new AppError('Collection request not found', {
        statusCode: 404,
        code: 'COLLECTION_REQUEST_NOT_FOUND',
      });
    }

    if (request.paymentStatus !== 'PAID') {
      throw new AppError('Recycling processing is only allowed after payment is PAID', {
        statusCode: 409,
        code: 'PAYMENT_REQUIRED',
        details: { paymentStatus: request.paymentStatus, status: request.status },
      });
    }

    if (request.status !== 'PAID') {
      throw new AppError(
        `Recycling records cannot be updated from status ${request.status}`,
        {
          statusCode: 409,
          code: 'INVALID_REQUEST_STATUS',
          details: { status: request.status },
        },
      );
    }

    const itemByCategory = new Map(
      request.items.map((item) => [String(item.categoryId), item]),
    );

    if (input.items.some((item) => !itemByCategory.has(item.categoryId))) {
      throw new AppError('Recycling items must match categories on this request', {
        statusCode: 400,
        code: 'ITEM_MISMATCH',
      });
    }

    // Validate any newly selected recycling centers are active.
    const selectedCenterIds = [
      ...new Set(
        [
          input.recyclingCenterId,
          ...input.items.map((item) => item.recyclingCenterId),
        ].filter((id): id is string => id !== undefined),
      ),
    ];

    if (selectedCenterIds.length > 0) {
      const centers = await RecyclingCenterModel.find({
        _id: { $in: selectedCenterIds.map(toObjectId) },
      })
        .select('isActive')
        .lean();

      const centerById = new Map(centers.map((c) => [String(c._id), c]));
      for (const centerId of selectedCenterIds) {
        const center = centerById.get(centerId);
        if (!center) {
          throw new AppError('Recycling center not found', {
            statusCode: 404,
            code: 'RECYCLING_CENTER_NOT_FOUND',
            details: { recyclingCenterId: centerId },
          });
        }
        if (!center.isActive) {
          throw new AppError('Cannot assign an inactive recycling center', {
            statusCode: 409,
            code: 'INACTIVE_RECYCLING_CENTER',
            details: { recyclingCenterId: centerId },
          });
        }
      }
    }

    const setFields: Record<string, unknown> = {};
    if (input.recyclingCenterId !== undefined) {
      setFields['recyclingCenterId'] = toObjectId(input.recyclingCenterId);
    }

    const arrayFilters: Record<string, unknown>[] = [];

    input.items.forEach((itemInput, index) => {
      const existingItem = itemByCategory.get(itemInput.categoryId)!;

      // The collected weight was already used to compute the final fee, so the
      // recycling step may complete a missing value but can never rewrite it.
      if (
        itemInput.actualWeightKg !== undefined &&
        existingItem.actualWeightKg !== undefined &&
        Math.abs(itemInput.actualWeightKg - existingItem.actualWeightKg) > WEIGHT_SPLIT_EPSILON
      ) {
        throw new AppError(
          `Actual collected weight for ${existingItem.categoryName} is already recorded (${existingItem.actualWeightKg} kg) and cannot be changed during recycling`,
          {
            statusCode: 400,
            code: 'WEIGHT_SPLIT_MISMATCH',
            details: {
              categoryId: itemInput.categoryId,
              actualWeightKg: existingItem.actualWeightKg,
              providedActualWeightKg: itemInput.actualWeightKg,
            },
          },
        );
      }

      const actualWeight = roundWeight(
        existingItem.actualWeightKg ?? itemInput.actualWeightKg ?? 0,
      );
      const recyclable = roundWeight(itemInput.recyclableWeightKg);
      const nonRecyclable = roundWeight(itemInput.nonRecyclableWeightKg);

      if (actualWeight <= 0) {
        throw new AppError(
          `Actual collected weight must be greater than zero for ${existingItem.categoryName}`,
          {
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            details: { categoryId: itemInput.categoryId },
          },
        );
      }

      if (Math.abs(recyclable + nonRecyclable - actualWeight) > WEIGHT_SPLIT_EPSILON) {
        throw new AppError(
          `Recyclable (${recyclable} kg) plus non-recyclable (${nonRecyclable} kg) must equal actual collected weight (${actualWeight} kg) for ${existingItem.categoryName}`,
          {
            statusCode: 400,
            code: 'WEIGHT_SPLIT_MISMATCH',
            details: {
              categoryId: itemInput.categoryId,
              actualWeightKg: actualWeight,
              recyclableWeightKg: recyclable,
              nonRecyclableWeightKg: nonRecyclable,
            },
          },
        );
      }

      const effectiveCenterId = itemInput.recyclingCenterId ?? input.recyclingCenterId;
      const prefix = `items.$[item${index}]`;
      if (itemInput.actualWeightKg !== undefined) {
        setFields[`${prefix}.actualWeightKg`] = actualWeight;
      }
      setFields[`${prefix}.recyclableWeightKg`] = recyclable;
      setFields[`${prefix}.nonRecyclableWeightKg`] = nonRecyclable;
      setFields[`${prefix}.processingStatus`] = itemInput.processingStatus;

      if (effectiveCenterId !== undefined) {
        setFields[`${prefix}.recyclingCenterId`] = toObjectId(effectiveCenterId);
      }
      if (itemInput.processingNotes !== undefined) {
        setFields[`${prefix}.processingNotes`] = itemInput.processingNotes;
      }

      arrayFilters.push({ [`item${index}.categoryId`]: existingItem.categoryId });
    });

    const updated = await CollectionRequestModel.findOneAndUpdate(
      {
        _id: toObjectId(requestId),
        operatorId: user._id,
        status: 'PAID',
        paymentStatus: 'PAID',
      },
      { $set: setFields },
      { returnDocument: 'after', runValidators: true, arrayFilters },
    ).lean();

    if (!updated) {
      throw new AppError('The request changed while saving recycling records; reload and try again', {
        statusCode: 409,
        code: 'REQUEST_CONFLICT',
      });
    }

    res.status(200).json({ request: await serializeOne(updated as unknown as CollectionRequestLike) });
  });

  /**
   * Completes a PAID request once every item/category is marked PROCESSED.
   * Atomically transitions status to COMPLETED and notifies the customer.
   */
  router.post('/:requestId/complete', ...operatorOnly, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const requestId = objectIdSchema.parse(req.params['requestId']);
    const existing = await CollectionRequestModel.findOne({
      _id: toObjectId(requestId),
      operatorId: user._id,
    });

    if (!existing) {
      throw new AppError('Collection request not found', {
        statusCode: 404,
        code: 'COLLECTION_REQUEST_NOT_FOUND',
      });
    }

    if (existing.paymentStatus !== 'PAID') {
      throw new AppError('Cannot complete an unpaid collection request', {
        statusCode: 409,
        code: 'PAYMENT_REQUIRED',
        details: { paymentStatus: existing.paymentStatus, status: existing.status },
      });
    }

    if (existing.status !== 'PAID') {
      throw new AppError(`This request cannot be completed from status ${existing.status}`, {
        statusCode: 409,
        code: 'INVALID_REQUEST_STATUS',
        details: { status: existing.status },
      });
    }

    const unprocessed = existing.items.filter((item) => item.processingStatus !== 'PROCESSED');
    if (unprocessed.length > 0) {
      throw new AppError(
        'Every waste category must be marked PROCESSED before completing the request',
        {
          statusCode: 409,
          code: 'ITEMS_NOT_PROCESSED',
          details: {
            pendingCategories: unprocessed.map((item) => String(item.categoryId)),
          },
        },
      );
    }

    const now = new Date();
    const updated = await CollectionRequestModel.findOneAndUpdate(
      {
        _id: toObjectId(requestId),
        operatorId: user._id,
        status: 'PAID',
        paymentStatus: 'PAID',
        items: { $not: { $elemMatch: { processingStatus: { $ne: 'PROCESSED' } } } },
      },
      {
        $set: { status: 'COMPLETED' },
        $push: {
          statusHistory: {
            status: 'COMPLETED',
            changedAt: now,
            note: 'Recycling processing completed by operator',
          },
        },
      },
      { returnDocument: 'after', runValidators: true },
    ).lean();

    if (!updated) {
      throw new AppError('The request could not be completed due to a concurrent update', {
        statusCode: 409,
        code: 'REQUEST_CONFLICT',
      });
    }

    const completed = updated as unknown as CollectionRequestLike;
    await queueNotification({
      userId: completed.customerId,
      type: 'REQUEST_COMPLETED',
      title: 'Pickup and recycling completed',
      message: `Your request ${requestLabel(completed)} has been processed and marked COMPLETED.`,
      collectionRequestId: completed._id,
    });

    res.status(200).json({ request: await serializeOne(completed) });
  });

  return router;
}
