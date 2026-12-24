import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import mongoose, { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import { requireAuth, requireRole, type AuthDependencies } from '../middleware/auth.js';
import { createRateLimit } from '../middleware/rate-limit.js';
import { CollectionRequestModel } from '../models/collection-request.js';
import type { CollectionRequest } from '../models/collection-request.js';
import { NotificationModel } from '../models/notification.js';
import { PaymentModel } from '../models/payment.js';
import { RecyclingCenterModel } from '../models/recycling-center.js';
import { ServiceAreaModel } from '../models/service-area.js';
import { UserProfileModel } from '../models/user-profile.js';
import { WasteCategoryModel } from '../models/waste-category.js';
import type { UploadIntegration } from '../services/cloudinary.js';
import { resolveCompletedUpload } from '../services/upload-intents.js';
import { PICKUP_TIME_SLOTS, REQUEST_STATUSES } from '../types/enums.js';
import {
  buildSort,
  escapeRegExp,
  internationalPhoneSchema,
  objectIdSchema,
  paginationMeta,
  parsePagination,
  sortOrderSchema,
} from '../utils/validation.js';

export interface CollectionRequestRouterOptions {
  authDependencies: AuthDependencies;
  uploadIntegration?: UploadIntegration;
}

export type CollectionRequestLike = CollectionRequest & { _id: Types.ObjectId };

export interface PublicServiceAreaRef {
  name: string;
  code: string;
}

export interface PublicRecyclingCenterRef {
  name: string;
  code: string;
}

/** Assigned-operator contact shown to the owning customer. */
export interface PublicOperatorRef {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
}

const DHAKA_OFFSET = '+06:00';
const MAX_PREFERRED_DAYS_AHEAD = 90;

const CANCELLABLE_STATUSES = ['REQUESTED', 'APPROVED', 'SCHEDULED'] as const;
const OPEN_STATUSES = ['REQUESTED', 'APPROVED', 'SCHEDULED'] as const;

const phoneSchema = internationalPhoneSchema;

const requestItemInputSchema = z
  .object({
    categoryId: objectIdSchema,
    estimatedWeightKg: z.number().positive().max(100_000),
    description: z.string().trim().max(500).optional(),
    wasteImage: z.string().trim().max(2048).optional(),
    wasteImagePublicId: z.string().trim().max(512).optional(),
  })
  .strict();

const pickupDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a YYYY-MM-DD date');

/**
 * Strict on purpose: customerRef/customerId, operator, status, saved price,
 * fee and any other server-owned field are rejected instead of silently
 * ignored. The server derives all of them.
 */
const createRequestSchema = z
  .object({
    items: z.array(requestItemInputSchema).min(1).max(20),
    serviceAreaId: objectIdSchema,
    pickupAddress: z.string().trim().min(5).max(500),
    contactPhone: phoneSchema.optional(),
    preferredDate: pickupDateSchema,
    preferredTimeSlot: z.enum(PICKUP_TIME_SLOTS),
    instructions: z.string().trim().max(1000).optional(),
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

const cancelRequestSchema = z
  .object({
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

const listQuerySchema = z.object({
  status: z.enum(REQUEST_STATUSES).optional(),
  q: z.string().trim().max(120).optional(),
  sort: z
    .enum(['createdAt', 'updatedAt', 'preferredDate', 'status', 'estimatedTotal', 'finalAmount'])
    .optional(),
  order: sortOrderSchema,
});

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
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

/** Human-readable, server-allocated request reference (e.g. ET-261220-A1B2C3). */
export function generateRequestNumber(now: Date = new Date()): string {
  const datePart = dhakaDateKey(now).slice(2).replace(/-/g, '');
  const randomPart = randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
  return `ET-${datePart}-${randomPart}`;
}

function parsePreferredDate(value: string, now: Date = new Date()): Date {
  const date = new Date(`${value}T00:00:00${DHAKA_OFFSET}`);

  if (Number.isNaN(date.getTime()) || dhakaDateKey(date) !== value) {
    throw new AppError('preferredDate must be a valid calendar date', {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      details: { field: 'preferredDate' },
    });
  }

  const earliest = new Date(`${dhakaDateKey(now)}T00:00:00${DHAKA_OFFSET}`);
  const latest = new Date(earliest.getTime() + MAX_PREFERRED_DAYS_AHEAD * 86_400_000);

  if (date < earliest) {
    throw new AppError('preferredDate cannot be in the past', {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      details: { field: 'preferredDate' },
    });
  }

  if (date > latest) {
    throw new AppError(`preferredDate must be within ${MAX_PREFERRED_DAYS_AHEAD} days`, {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      details: { field: 'preferredDate' },
    });
  }

  return date;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as Record<string, unknown>)['code'] === 11_000
  );
}

async function createRequestWithNumber(data: Record<string, unknown>) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await CollectionRequestModel.create({
        ...data,
        requestNumber: generateRequestNumber(),
      });
    } catch (error) {
      if (isDuplicateKeyError(error) && attempt < 4) {
        continue;
      }
      throw error;
    }
  }

  throw new AppError('Could not allocate a request number', {
    statusCode: 503,
    code: 'REQUEST_NUMBER_UNAVAILABLE',
  });
}

interface SubmittedNotification {
  userId: Types.ObjectId;
  title: string;
  message: string;
}

/**
 * Stores a confirmation for the customer and one notification per active
 * ADMIN so new requests surface in the admin bell and notifications page.
 * Recipients are deduplicated by profile id and every write is best effort:
 * neither an admin lookup failure nor a notification error can undo an
 * already submitted request.
 */
async function notifyRequestSubmitted(
  customerId: Types.ObjectId,
  requestId: Types.ObjectId,
  label: string,
): Promise<void> {
  const entries: SubmittedNotification[] = [
    {
      userId: customerId,
      title: 'Pickup request received',
      message: `Your pickup request ${label} was submitted. We will review it shortly.`,
    },
  ];

  try {
    const admins = await UserProfileModel.find({ role: 'ADMIN', isActive: true })
      .select('_id')
      .lean();
    const recipients = new Set([String(customerId)]);

    for (const admin of admins) {
      const adminId = admin._id;
      if (!adminId || !Types.ObjectId.isValid(adminId)) {
        continue;
      }
      const key = String(adminId);
      if (recipients.has(key)) {
        continue;
      }
      recipients.add(key);
      entries.push({
        userId: adminId,
        title: 'New pickup request',
        message: `Pickup request ${label} was submitted and is waiting for review.`,
      });
    }
  } catch {
    // Admin lookup is best effort; the customer confirmation still proceeds.
  }

  await Promise.allSettled(
    entries.map((entry) =>
      NotificationModel.create({
        userId: entry.userId,
        type: 'REQUEST_SUBMITTED',
        title: entry.title,
        message: entry.message,
        collectionRequestId: requestId,
        isRead: false,
      }),
    ),
  );
}

export function toPublicCollectionRequest(
  request: CollectionRequestLike,
  extras: {
    serviceArea?: PublicServiceAreaRef | null;
    recyclingCenter?: PublicRecyclingCenterRef | null;
    operator?: PublicOperatorRef | null;
  } = {},
) {  const items = request.items.map((item) => ({
    categoryId: String(item.categoryId),
    categoryName: item.categoryName,
    unitPriceAtRequest: item.unitPriceAtRequest,
    estimatedWeightKg: item.estimatedWeightKg,
    estimatedLineTotal: roundMoney(item.unitPriceAtRequest * item.estimatedWeightKg),
    actualWeightKg: item.actualWeightKg ?? null,
    description: item.description ?? null,
    wasteImage: item.wasteImage ?? null,
    recyclableWeightKg: item.recyclableWeightKg ?? null,
    nonRecyclableWeightKg: item.nonRecyclableWeightKg ?? null,
    recyclingCenterId: item.recyclingCenterId ? String(item.recyclingCenterId) : null,
    processingNotes: item.processingNotes ?? null,
    processingStatus: item.processingStatus,
  }));

  const recyclableWeightKg =
    Math.round(
      items.reduce((total, item) => total + (item.recyclableWeightKg ?? 0), 0) * 1000,
    ) / 1000;
  const nonRecyclableWeightKg =
    Math.round(
      items.reduce((total, item) => total + (item.nonRecyclableWeightKg ?? 0), 0) * 1000,
    ) / 1000;
  const processedCount = items.filter((item) => item.processingStatus === 'PROCESSED').length;
  const totalCount = items.length;
  const hasRecyclingData =
    request.recyclingCenterId !== undefined ||
    processedCount > 0 ||
    items.some(
      (item) => item.recyclableWeightKg !== null || item.nonRecyclableWeightKg !== null,
    );

  const statusHistory = [...(request.statusHistory ?? [])]
    .sort((a, b) => a.changedAt.getTime() - b.changedAt.getTime())
    .map((event) => ({
      status: event.status,
      changedAt: event.changedAt,
      note: event.note ?? null,
    }));

  return {
    id: String(request._id),
    requestNumber: request.requestNumber ?? null,
    status: request.status,
    paymentStatus: request.paymentStatus,
    serviceAreaId: String(request.serviceAreaId),
    serviceArea: extras.serviceArea ?? null,
    pickupAddress: request.pickupAddress,
    contactPhone: request.contactPhone ?? null,
    preferredDate: request.preferredDate ?? null,
    preferredTimeSlot: request.preferredTimeSlot ?? null,
    instructions: request.instructions ?? null,
    items,
    estimatedTotalWeightKg: roundMoney(
      items.reduce((total, item) => total + item.estimatedWeightKg, 0),
    ),
    estimatedTotal: request.estimatedTotal ?? 0,
    finalAmount: request.finalAmount ?? null,
    currency: request.currency ?? 'BDT',
    scheduledAt: request.scheduledAt ?? null,
    operator: extras.operator ?? null,
    collectedAt: request.collectedAt ?? null,
    proofImage: request.proofImage ?? null,
    collectionNotes: request.collectionNotes ?? null,
    recyclingCenterId: request.recyclingCenterId ? String(request.recyclingCenterId) : null,
    recyclingCenter: extras.recyclingCenter ?? null,
    recyclingSummary: hasRecyclingData
      ? {
          recyclableWeightKg,
          nonRecyclableWeightKg,
          recyclingCenterId: request.recyclingCenterId
            ? String(request.recyclingCenterId)
            : null,
          processedCount,
          totalCount,
        }
      : null,
    statusHistory,
    cancelledAt: request.cancelledAt ?? null,
    cancellationReason: request.cancellationReason ?? null,
    createdAt: request.createdAt,
    updatedAt: request.updatedAt,
  };
}

interface RequestStats {
  totalRequests?: number;
  openRequests?: number;
  pendingRequests?: number;
  scheduledRequests?: number;
  completedRequests?: number;
  cancelledRequests?: number;
  estimatedValue?: number;
  finalValue?: number;
}

interface PaymentStats {
  paidAmount?: number;
  paymentCount?: number;
}

/**
 * Enriches a request with the current area/center labels. Both the detail and
 * cancellation responses use it so a status change never drops the labels.
 */
async function loadRequestExtras(request: CollectionRequestLike): Promise<{
  serviceArea: PublicServiceAreaRef | null;
  recyclingCenter: PublicRecyclingCenterRef | null;
  operator: PublicOperatorRef | null;
}> {
  const [serviceArea, recyclingCenter] = await Promise.all([
    ServiceAreaModel.findById(request.serviceAreaId).select('name code').lean(),
    request.recyclingCenterId
      ? RecyclingCenterModel.findById(request.recyclingCenterId).select('name code').lean()
      : Promise.resolve(null),
  ]);

  // Best-effort enrichment: a lookup failure must never break the customer's
  // own request view.
  type OperatorProfileLike = { authUserId: string; phone?: string | null };
  let operatorProfile: OperatorProfileLike | null = null;
  if (request.operatorId) {
    try {
      const query = UserProfileModel.findById(request.operatorId) as unknown as {
        select?: (fields: string) => { lean: () => Promise<unknown> };
      } | null;
      const result = query && typeof query.select === 'function'
        ? await query.select('authUserId phone').lean()
        : await query;
      operatorProfile = (result ?? null) as OperatorProfileLike | null;
    } catch {
      operatorProfile = null;
    }
  }

  let operator: PublicOperatorRef | null = null;
  if (operatorProfile) {
    // Name/email live on the Better Auth user row; look it up best-effort so
    // a missing auth record never breaks the customer's own request view.
    let name: string | null = null;
    let email: string | null = null;
    try {
      const db = mongoose.connection.db;
      if (db) {
        const projection = { projection: { name: 1, email: 1 } };
        const authUser =
          (await db
            .collection('user')
            .findOne({ _id: operatorProfile.authUserId } as never, projection)) ??
          (/^[a-f\d]{24}$/i.test(operatorProfile.authUserId)
            ? await db
                .collection('user')
                .findOne({ _id: new Types.ObjectId(operatorProfile.authUserId) }, projection)
            : null);
        name = typeof authUser?.['name'] === 'string' ? authUser['name'] : null;
        email = typeof authUser?.['email'] === 'string' ? authUser['email'] : null;
      }
    } catch {
      name = null;
      email = null;
    }
    operator = {
      id: String(request.operatorId),
      name,
      email,
      phone: operatorProfile.phone ?? null,
    };
  }

  return {
    serviceArea: serviceArea ? { name: serviceArea.name, code: serviceArea.code } : null,
    recyclingCenter: recyclingCenter
      ? { name: recyclingCenter.name, code: recyclingCenter.code }
      : null,
    operator,
  };
}

export function createCollectionRequestRouter({
  authDependencies,
  uploadIntegration,
}: CollectionRequestRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(authDependencies);
  // Per-user budget on request creation: each submission writes a document,
  // allocates a request number and fans out notifications.
  const createRequestLimit = createRateLimit({
    windowMs: 60_000,
    max: 30,
    scope: 'collection-create',
    code: 'REQUEST_RATE_LIMITED',
    message: 'Too many pickup requests. Please wait a moment and try again.',
  });

  router.get('/summary', authenticate, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const [requestStats, paymentStats, wasteStats] = await Promise.all([
      CollectionRequestModel.aggregate([
        { $match: { customerId: user._id } },
        {
          $group: {
            _id: null,
            totalRequests: { $sum: 1 },
            openRequests: {
              $sum: { $cond: [{ $in: ['$status', OPEN_STATUSES] }, 1, 0] },
            },
            pendingRequests: {
              $sum: { $cond: [{ $eq: ['$status', 'REQUESTED'] }, 1, 0] },
            },
            scheduledRequests: {
              $sum: { $cond: [{ $eq: ['$status', 'SCHEDULED'] }, 1, 0] },
            },
            completedRequests: {
              $sum: { $cond: [{ $in: ['$status', ['PAID', 'COMPLETED']] }, 1, 0] },
            },
            cancelledRequests: {
              $sum: { $cond: [{ $eq: ['$status', 'CANCELLED'] }, 1, 0] },
            },
            estimatedValue: { $sum: { $ifNull: ['$estimatedTotal', 0] } },
            finalValue: { $sum: { $ifNull: ['$finalAmount', 0] } },
          },
        },
      ]),
      PaymentModel.aggregate([
        { $match: { customerId: user._id, status: 'PAID' } },
        { $group: { _id: null, paidAmount: { $sum: '$amount' }, paymentCount: { $sum: 1 } } },
      ]),
      CollectionRequestModel.aggregate([
        { $match: { customerId: user._id } },
        { $unwind: '$items' },
        {
          $group: {
            _id: null,
            totalWasteCollectedKg: { $sum: { $ifNull: ['$items.actualWeightKg', 0] } },
          },
        },
      ]),
    ]);

    const stats = (requestStats[0] ?? {}) as RequestStats;
    const payments = (paymentStats[0] ?? {}) as PaymentStats;
    const waste = (wasteStats[0] ?? {}) as { totalWasteCollectedKg?: number };

    res.status(200).json({
      summary: {
        totalRequests: stats.totalRequests ?? 0,
        openRequests: stats.openRequests ?? 0,
        pendingRequests: stats.pendingRequests ?? 0,
        scheduledRequests: stats.scheduledRequests ?? 0,
        completedRequests: stats.completedRequests ?? 0,
        cancelledRequests: stats.cancelledRequests ?? 0,
        estimatedValue: roundMoney(stats.estimatedValue ?? 0),
        finalValue: roundMoney(stats.finalValue ?? 0),
        totalWasteCollectedKg: Math.round((waste.totalWasteCollectedKg ?? 0) * 1000) / 1000,
        paidAmount: roundMoney(payments.paidAmount ?? 0),
        paymentCount: payments.paymentCount ?? 0,
      },
    });
  });

  router.get('/', authenticate, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const pagination = parsePagination(req.query);
    const filters = listQuerySchema.parse(req.query);
    const query: Record<string, unknown> = { customerId: user._id };
    if (filters.status !== undefined) {
      query['status'] = filters.status;
    }
    if (filters.q !== undefined) {
      // Escaped user input inside a RegExp: never a raw Mongo operator.
      const pattern = new RegExp(escapeRegExp(filters.q), 'i');
      query['$or'] = [
        { requestNumber: pattern },
        { pickupAddress: pattern },
        { 'items.categoryName': pattern },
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
      requests: requests.map((request) =>
        toPublicCollectionRequest(request as CollectionRequestLike),
      ),
      pagination: paginationMeta(pagination, total),
    });
  });

  router.post('/', authenticate, createRequestLimit, requireRole('CUSTOMER'), async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const input = createRequestSchema.parse(req.body);
    const preferredDate = parsePreferredDate(input.preferredDate);

    const serviceArea = await ServiceAreaModel.findOne({
      _id: new Types.ObjectId(input.serviceAreaId),
      isActive: true,
    })
      .select('name code')
      .lean();

    if (!serviceArea) {
      throw new AppError('The selected service area is not available', {
        statusCode: 400,
        code: 'SERVICE_AREA_UNAVAILABLE',
      });
    }

    const categoryIds = input.items.map((item) => new Types.ObjectId(item.categoryId));
    const categories = await WasteCategoryModel.find({
      _id: { $in: categoryIds },
      isActive: true,
    }).lean();
    const categoryById = new Map(
      categories.map((category) => [
        String(category._id),
        category as (typeof categories)[number] & { _id: Types.ObjectId },
      ]),
    );

    if (categoryById.size !== categoryIds.length) {
      throw new AppError('One or more waste categories are not available', {
        statusCode: 400,
        code: 'CATEGORY_UNAVAILABLE',
      });
    }

    const items = await Promise.all(
      input.items.map(async (item) => {
        const category = categoryById.get(item.categoryId);
        if (!category) {
          throw new AppError('One or more waste categories are not available', {
            statusCode: 400,
            code: 'CATEGORY_UNAVAILABLE',
          });
        }

        let image: { secureUrl: string; publicId: string } | null = null;
        if (item.wasteImagePublicId !== undefined || item.wasteImage !== undefined) {
          image = await resolveCompletedUpload({
            ownerId: String(user._id),
            purposes: ['WASTE_ITEM_IMAGE'],
            ...(item.wasteImagePublicId !== undefined
              ? { publicId: item.wasteImagePublicId }
              : {}),
            ...(item.wasteImage !== undefined ? { url: item.wasteImage } : {}),
            ...(uploadIntegration ? { uploadIntegration } : {}),
          });
        }

        return {
          categoryId: new Types.ObjectId(item.categoryId),
          categoryName: category.name,
          // Current Admin price, never a client-supplied value.
          unitPriceAtRequest: category.pricePerKg,
          estimatedWeightKg: item.estimatedWeightKg,
          ...(item.description !== undefined ? { description: item.description } : {}),
          ...(image
            ? { wasteImage: image.secureUrl, wasteImagePublicId: image.publicId }
            : {}),
        };
      }),
    );

    const estimatedTotal = roundMoney(
      items.reduce((total, item) => total + item.unitPriceAtRequest * item.estimatedWeightKg, 0),
    );

    const contactPhone = input.contactPhone ?? user.phone;
    const payload = req.auth?.payload;
    const snapshotName = typeof payload?.['name'] === 'string' ? payload['name'] : undefined;
    const snapshotEmail = typeof payload?.['email'] === 'string' ? payload['email'] : undefined;
    const now = new Date();

    const request = await createRequestWithNumber({
      customerId: user._id,
      customerSnapshot: {
        profileId: user._id,
        authUserId: user.authUserId,
        ...(snapshotName !== undefined ? { name: snapshotName } : {}),
        ...(snapshotEmail !== undefined ? { email: snapshotEmail } : {}),
        ...(contactPhone !== undefined ? { phone: contactPhone } : {}),
      },
      serviceAreaId: new Types.ObjectId(input.serviceAreaId),
      pickupAddress: input.pickupAddress,
      ...(contactPhone !== undefined ? { contactPhone } : {}),
      status: 'REQUESTED',
      paymentStatus: 'UNPAID',
      items,
      preferredDate,
      preferredTimeSlot: input.preferredTimeSlot,
      ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
      estimatedTotal,
      currency: 'BDT',
      statusHistory: [
        { status: 'REQUESTED', changedAt: now, note: 'Pickup request submitted' },
      ],
    });

    // Best effort: a notification failure must never hide a submitted request.
    await notifyRequestSubmitted(
      user._id,
      request._id,
      request.requestNumber ?? String(request._id),
    );

    res.status(201).json({
      request: toPublicCollectionRequest(
        request.toObject() as CollectionRequestLike,
        { serviceArea: { name: serviceArea.name, code: serviceArea.code } },
      ),
    });
  });

  router.get('/:requestId', authenticate, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const requestId = objectIdSchema.parse(req.params['requestId']);
    const request = await CollectionRequestModel.findOne({
      _id: requestId,
      customerId: user._id,
    }).lean();

    if (!request) {
      // Deliberately 404 rather than 403: never reveal that another
      // customer's request exists.
      throw new AppError('Collection request not found', {
        statusCode: 404,
        code: 'COLLECTION_REQUEST_NOT_FOUND',
      });
    }

    const extras = await loadRequestExtras(request as CollectionRequestLike);

    res.status(200).json({
      request: toPublicCollectionRequest(request as CollectionRequestLike, extras),
    });
  });

  router.post('/:requestId/cancel', authenticate, requireRole('CUSTOMER'), async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const requestId = objectIdSchema.parse(req.params['requestId']);
    const input = cancelRequestSchema.parse(req.body ?? {});
    const reason =
      input.reason !== undefined && input.reason.length > 0 ? input.reason : undefined;
    const now = new Date();

    // The status filter is part of the atomic update: once an operator has
    // started collection, the document can no longer match and is untouched.
    const cancelled = await CollectionRequestModel.findOneAndUpdate(
      {
        _id: requestId,
        customerId: user._id,
        status: { $in: CANCELLABLE_STATUSES },
      },
      {
        $set: {
          status: 'CANCELLED',
          cancelledAt: now,
          ...(reason !== undefined ? { cancellationReason: reason } : {}),
        },
        $push: {
          statusHistory: {
            status: 'CANCELLED',
            changedAt: now,
            note: reason ?? 'Cancelled by customer',
          },
        },
      },
      { returnDocument: 'after', runValidators: true },
    ).lean();

    if (!cancelled) {
      const existing = await CollectionRequestModel.findOne({
        _id: requestId,
        customerId: user._id,
      })
        .select('status')
        .lean();

      if (!existing) {
        throw new AppError('Collection request not found', {
          statusCode: 404,
          code: 'COLLECTION_REQUEST_NOT_FOUND',
        });
      }

      throw new AppError(
        `This request can no longer be cancelled (status ${existing.status})`,
        {
          statusCode: 409,
          code: 'CANCELLATION_NOT_ALLOWED',
          details: { status: existing.status },
        },
      );
    }

    const cancelledRequest = cancelled as CollectionRequestLike;
    const extras = await loadRequestExtras(cancelledRequest);

    res.status(200).json({
      request: toPublicCollectionRequest(cancelledRequest, extras),
    });
  });

  return router;
}
