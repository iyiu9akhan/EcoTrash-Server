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
import { REQUEST_STATUSES } from '../types/enums.js';
import {
  buildSort,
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

/** Capture is allowed once an ADMIN has approved (and possibly scheduled) the pickup. */
const COLLECTABLE_STATUSES = ['APPROVED', 'SCHEDULED'] as const;
const SCHEDULABLE_STATUS = 'APPROVED';
const ACTIVE_STATUSES = ['APPROVED', 'SCHEDULED', 'COLLECTED', 'AWAITING_PAYMENT'] as const;

const listQuerySchema = z.object({
  status: z.enum(REQUEST_STATUSES).optional(),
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
   * Captures the real collected weights and derives the final fee from the
   * immutable per-kg snapshots saved on the request. The operator can never
   * send a price or a fee: the server computes and persists both.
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
      weights.set(item.categoryId, weight);
    }

    // The final fee is always actual kg x the saved per-kg snapshot, rounded
    // once at the end in BDT.
    const finalAmount = roundMoney(
      request.items.reduce(
        (total, item) => total + (weights.get(String(item.categoryId)) ?? 0) * item.unitPriceAtRequest,
        0,
      ),
    );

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
      status: 'AWAITING_PAYMENT',
      finalAmount,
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
          $each: [
            {
              status: 'COLLECTED',
              changedAt: collectedAt,
              note: 'Collection captured by operator',
            },
            {
              status: 'AWAITING_PAYMENT',
              changedAt: now,
              note: `Final fee calculated from actual weights: BDT ${finalAmount}`,
            },
          ],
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
      type: 'PAYMENT_DUE',
      title: 'Collection complete - payment due',
      message: `Request ${requestLabel(collected)} was collected. The final fee is BDT ${finalAmount}; please complete payment.`,
      collectionRequestId: collected._id,
    });

    res.status(200).json({ request: await serializeOne(collected) });
  });

  return router;
}
