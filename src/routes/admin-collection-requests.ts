import { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import { requireAuth, requireRole, type AuthDependencies } from '../middleware/auth.js';
import { CollectionRequestModel } from '../models/collection-request.js';
import { NotificationModel } from '../models/notification.js';
import { PaymentModel } from '../models/payment.js';
import { RecyclingCenterModel } from '../models/recycling-center.js';
import { ServiceAreaModel } from '../models/service-area.js';
import { UserProfileModel } from '../models/user-profile.js';
import { PAYMENT_STATUSES, REQUEST_STATUSES } from '../types/enums.js';
import {
  buildSort,
  escapeRegExp,
  objectIdSchema,
  paginationMeta,
  parsePagination,
  sortOrderSchema,
  toObjectId,
} from '../utils/validation.js';
import { getAuthUserIdentities, type AuthUserIdentity } from '../utils/auth-users.js';
import {
  toPublicCollectionRequest,
  type CollectionRequestLike,
} from './collection-requests.js';

export interface AdminCollectionRequestRouterOptions {
  authDependencies: AuthDependencies;
}

const ASSIGNABLE_STATUSES = ['APPROVED', 'SCHEDULED'] as const;
const REJECTABLE_STATUSES = ['REQUESTED', 'APPROVED'] as const;
const COLLECTION_HISTORY_STATUSES = [
  'COLLECTED',
  'AWAITING_PAYMENT',
  'PAID',
  'COMPLETED',
] as const;

const listQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  status: z.enum(REQUEST_STATUSES).optional(),
  paymentStatus: z.enum(PAYMENT_STATUSES).optional(),
  serviceAreaId: objectIdSchema.optional(),
  operatorId: objectIdSchema.optional(),
  sort: z
    .enum(['createdAt', 'updatedAt', 'status', 'requestNumber', 'preferredDate', 'estimatedTotal'])
    .optional(),
  order: sortOrderSchema,
});

const assignSchema = z
  .object({
    operatorId: objectIdSchema,
  })
  .strict();

const rejectSchema = z
  .object({
    reason: z.string().trim().min(3, 'Provide a rejection reason').max(500),
  })
  .strict();

const weightOverrideSchema = z
  .object({
    reason: z.string().trim().min(10, 'Provide a reason of at least 10 characters').max(500),
  })
  .strict();

const CANCELLABLE_STATUSES = ['REQUESTED', 'APPROVED', 'SCHEDULED'] as const;

const adminCancelSchema = z
  .object({
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

interface OperatorSummary {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  serviceAreaId: string | null;
  recyclingCenterId: string | null;
  isActive: boolean;
}

interface CustomerSummary {
  profileId: string;
  authUserId: string;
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
    authUserId: snapshot.authUserId,
    name: snapshot.name ?? null,
    email: snapshot.email ?? null,
    phone: snapshot.phone ?? null,
  };
}

function toOperatorSummary(
  operator: {
    _id: Types.ObjectId;
    phone?: string | null;
    serviceAreaId?: Types.ObjectId | null;
    recyclingCenterId?: Types.ObjectId | null;
    isActive: boolean;
  } | null,
  identity?: AuthUserIdentity,
): OperatorSummary | null {
  if (!operator) {
    return null;
  }

  return {
    id: String(operator._id),
    name: identity?.name ?? null,
    email: identity?.email ?? null,
    phone: operator.phone ?? null,
    serviceAreaId: operator.serviceAreaId ? String(operator.serviceAreaId) : null,
    recyclingCenterId: operator.recyclingCenterId ? String(operator.recyclingCenterId) : null,
    isActive: operator.isActive,
  };
}

function adminExtras(request: CollectionRequestLike, operator: OperatorSummary | null) {
  return {
    customer: toCustomerSummary(request),
    operator,
    approvedAt: request.approvedAt ?? null,
    rejectedAt: request.rejectedAt ?? null,
    rejectionReason: request.rejectionReason ?? null,
    operatorAssignedAt: request.operatorAssignedAt ?? null,
    weightOverride: request.weightOverride
      ? {
          approvedBy: String(request.weightOverride.approvedBy),
          approvedAt: request.weightOverride.approvedAt,
          reason: request.weightOverride.reason,
        }
      : null,
  };
}

async function findOperator(operatorId: string) {
  const operator = await UserProfileModel.findOne({
    _id: toObjectId(operatorId),
    role: 'OPERATOR',
  });

  if (!operator) {
    throw new AppError('Operator not found', {
      statusCode: 404,
      code: 'OPERATOR_NOT_FOUND',
    });
  }

  if (!operator.isActive) {
    throw new AppError('Only an active operator can be assigned', {
      statusCode: 409,
      code: 'OPERATOR_INACTIVE',
    });
  }

  return operator;
}

interface NotificationEntry {
  userId: Types.ObjectId;
  type: string;
  title: string;
  message: string;
  collectionRequestId: Types.ObjectId;
}

/**
 * Notification records are best-effort: a failure here must never undo or
 * hide an already committed request status change.
 */
async function queueNotifications(entries: readonly NotificationEntry[]): Promise<void> {
  if (entries.length === 0) {
    return;
  }

  await Promise.allSettled(
    entries.map((entry) =>
      NotificationModel.create({
        userId: entry.userId,
        type: entry.type,
        title: entry.title,
        message: entry.message,
        collectionRequestId: entry.collectionRequestId,
        isRead: false,
      }),
    ),
  );
}

function requestLabel(request: CollectionRequestLike): string {
  return request.requestNumber ?? String(request._id);
}

async function serializeOne(request: CollectionRequestLike) {
  const [serviceArea, recyclingCenter, operator] = await Promise.all([
    ServiceAreaModel.findById(request.serviceAreaId).select('name code').lean(),
    request.recyclingCenterId
      ? RecyclingCenterModel.findById(request.recyclingCenterId).select('name code').lean()
      : Promise.resolve(null),
    request.operatorId ? UserProfileModel.findById(request.operatorId) : Promise.resolve(null),
  ]);
  const identities = operator
    ? await getAuthUserIdentities([operator.authUserId])
    : new Map<string, AuthUserIdentity>();

  return {
    ...toPublicCollectionRequest(request, {
      serviceArea: serviceArea ? { name: serviceArea.name, code: serviceArea.code } : null,
      recyclingCenter: recyclingCenter
        ? { name: recyclingCenter.name, code: recyclingCenter.code }
        : null,
    }),
    ...adminExtras(
      request,
      toOperatorSummary(operator, operator ? identities.get(operator.authUserId) : undefined),
    ),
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
  const operatorIds = [
    ...new Set(
      requests
        .map((request) => (request.operatorId ? String(request.operatorId) : null))
        .filter((id): id is string => id !== null),
    ),
  ];

  const [areas, centers, operators] = await Promise.all([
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
    operatorIds.length > 0
      ? UserProfileModel.find({ _id: { $in: operatorIds.map(toObjectId) } }).select(
          'authUserId phone serviceAreaId recyclingCenterId isActive',
        )
      : Promise.resolve([]),
  ]);
  const identities = await getAuthUserIdentities(
    operators.map((operator) => operator.authUserId),
  );

  const areaById = new Map(areas.map((area) => [String(area._id), area]));
  const centerById = new Map(centers.map((center) => [String(center._id), center]));
  const operatorById = new Map(operators.map((operator) => [String(operator._id), operator]));

  return requests.map((request) => {
    const area = areaById.get(String(request.serviceAreaId));
    const center = request.recyclingCenterId
      ? centerById.get(String(request.recyclingCenterId))
      : undefined;
    const operator = request.operatorId
      ? operatorById.get(String(request.operatorId))
      : undefined;

    return {
      ...toPublicCollectionRequest(request, {
        serviceArea: area ? { name: area.name, code: area.code } : null,
        recyclingCenter: center ? { name: center.name, code: center.code } : null,
      }),
      ...adminExtras(
        request,
        toOperatorSummary(
          operator ?? null,
          operator ? identities.get(operator.authUserId) : undefined,
        ),
      ),
    };
  });
}

async function readStatus(requestId: string) {
  return CollectionRequestModel.findById(requestId).select('status').lean();
}

async function assertRequestExists(requestId: string) {
  const existing = await readStatus(requestId);
  if (!existing) {
    throw new AppError('Collection request not found', {
      statusCode: 404,
      code: 'REQUEST_NOT_FOUND',
    });
  }
  return existing;
}

export function createAdminCollectionRequestRouter({
  authDependencies,
}: AdminCollectionRequestRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(authDependencies);
  const adminOnly = [authenticate, requireRole('ADMIN')] as const;

  router.get('/', ...adminOnly, async (req, res) => {
    const pagination = parsePagination(req.query);
    const filters = listQuerySchema.parse(req.query);
    const query: Record<string, unknown> = {};

    if (filters.status !== undefined) {
      query['status'] = filters.status;
    }
    if (filters.paymentStatus !== undefined) {
      query['paymentStatus'] = filters.paymentStatus;
    }
    if (filters.serviceAreaId !== undefined) {
      query['serviceAreaId'] = toObjectId(filters.serviceAreaId);
    }
    if (filters.operatorId !== undefined) {
      query['operatorId'] = toObjectId(filters.operatorId);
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

  router.get('/:requestId', ...adminOnly, async (req, res) => {
    const requestId = objectIdSchema.parse(req.params['requestId']);
    const request = await CollectionRequestModel.findById(requestId).lean();

    if (!request) {
      throw new AppError('Collection request not found', {
        statusCode: 404,
        code: 'REQUEST_NOT_FOUND',
      });
    }

    res.status(200).json({
      request: await serializeOne(request as unknown as CollectionRequestLike),
    });
  });

  /**
   * Approve = assign an ACTIVE operator and move REQUESTED -> APPROVED in one
   * conditional update. The status filter makes a concurrent second review
   * impossible.
   */
  router.post('/:requestId/approve', ...adminOnly, async (req, res) => {
    const requestId = objectIdSchema.parse(req.params['requestId']);
    const { operatorId } = assignSchema.parse(req.body);
    const operator = await findOperator(operatorId);
    const now = new Date();

    const updated = await CollectionRequestModel.findOneAndUpdate(
      { _id: toObjectId(requestId), status: 'REQUESTED' },
      {
        $set: {
          status: 'APPROVED',
          operatorId: operator._id,
          operatorAssignedAt: now,
          approvedAt: now,
        },
        $push: {
          statusHistory: {
            status: 'APPROVED',
            changedAt: now,
            note: 'Approved and assigned to an operator',
          },
        },
      },
      { returnDocument: 'after', runValidators: true },
    ).lean();

    if (!updated) {
      const existing = await assertRequestExists(requestId);
      throw new AppError(`This request cannot be approved from status ${existing.status}`, {
        statusCode: 409,
        code: 'INVALID_REQUEST_STATUS',
        details: { status: existing.status },
      });
    }

    const approved = updated as unknown as CollectionRequestLike;
    await queueNotifications([
      {
        userId: approved.customerId,
        type: 'REQUEST_APPROVED',
        title: 'Pickup request approved',
        message: `Your pickup request ${requestLabel(approved)} was approved and assigned to an operator.`,
        collectionRequestId: approved._id,
      },
      {
        userId: operator._id,
        type: 'REQUEST_ASSIGNED',
        title: 'New pickup assigned',
        message: `Pickup request ${requestLabel(approved)} was assigned to you.`,
        collectionRequestId: approved._id,
      },
    ]);

    res.status(200).json({ request: await serializeOne(approved) });
  });

  router.post('/:requestId/reject', ...adminOnly, async (req, res) => {
    const requestId = objectIdSchema.parse(req.params['requestId']);
    const { reason } = rejectSchema.parse(req.body);
    const now = new Date();

    const updated = await CollectionRequestModel.findOneAndUpdate(
      {
        _id: toObjectId(requestId),
        status: { $in: REJECTABLE_STATUSES },
      },
      {
        $set: { status: 'REJECTED', rejectedAt: now, rejectionReason: reason },
        $push: {
          statusHistory: {
            status: 'REJECTED',
            changedAt: now,
            note: `Rejected: ${reason}`,
          },
        },
      },
      { returnDocument: 'after', runValidators: true },
    ).lean();

    if (!updated) {
      const existing = await assertRequestExists(requestId);
      throw new AppError(`This request cannot be rejected from status ${existing.status}`, {
        statusCode: 409,
        code: 'INVALID_REQUEST_STATUS',
        details: { status: existing.status },
      });
    }

    const rejected = updated as unknown as CollectionRequestLike;
    const entries: NotificationEntry[] = [
      {
        userId: rejected.customerId,
        type: 'REQUEST_REJECTED',
        title: 'Pickup request rejected',
        message: `Your pickup request ${requestLabel(rejected)} was rejected: ${reason}`,
        collectionRequestId: rejected._id,
      },
    ];

    if (rejected.operatorId) {
      entries.push({
        userId: rejected.operatorId,
        type: 'REQUEST_REJECTED',
        title: 'Assigned pickup rejected',
        message: `Pickup request ${requestLabel(rejected)} was rejected by an administrator: ${reason}`,
        collectionRequestId: rejected._id,
      });
    }

    await queueNotifications(entries);

    res.status(200).json({ request: await serializeOne(rejected) });
  });

  /**
   * Reassignment is only allowed before collection begins, and only to
   * another ACTIVE operator.
   */
  router.post('/:requestId/reassign', ...adminOnly, async (req, res) => {
    const requestId = objectIdSchema.parse(req.params['requestId']);
    const { operatorId } = assignSchema.parse(req.body);
    const operator = await findOperator(operatorId);

    const current = await CollectionRequestModel.findById(requestId)
      .select('status operatorId collectedAt')
      .lean();

    if (!current) {
      throw new AppError('Collection request not found', {
        statusCode: 404,
        code: 'REQUEST_NOT_FOUND',
      });
    }

    if (
      !(ASSIGNABLE_STATUSES as readonly string[]).includes(current.status) ||
      current.collectedAt !== undefined
    ) {
      throw new AppError(
        `This request cannot be reassigned from status ${current.status}`,
        {
          statusCode: 409,
          code: 'INVALID_REQUEST_STATUS',
          details: { status: current.status },
        },
      );
    }

    if (current.operatorId && String(current.operatorId) === operatorId) {
      throw new AppError('The request is already assigned to this operator', {
        statusCode: 400,
        code: 'OPERATOR_UNCHANGED',
      });
    }

    const now = new Date();
    const updated = await CollectionRequestModel.findOneAndUpdate(
      {
        _id: toObjectId(requestId),
        status: { $in: ASSIGNABLE_STATUSES },
        ...(current.operatorId ? { operatorId: current.operatorId } : {}),
      },
      {
        $set: { operatorId: operator._id, operatorAssignedAt: now },
        $push: {
          statusHistory: {
            status: current.status,
            changedAt: now,
            note: 'Reassigned to another operator',
          },
        },
      },
      { returnDocument: 'after', runValidators: true },
    ).lean();

    if (!updated) {
      throw new AppError('The request changed while reassigning; reload and try again', {
        statusCode: 409,
        code: 'REQUEST_CONFLICT',
      });
    }

    const reassigned = updated as unknown as CollectionRequestLike;
    const entries: NotificationEntry[] = [
      {
        userId: reassigned.customerId,
        type: 'REQUEST_REASSIGNED',
        title: 'Pickup operator updated',
        message: `The operator for pickup request ${requestLabel(reassigned)} was updated.`,
        collectionRequestId: reassigned._id,
      },
      {
        userId: operator._id,
        type: 'REQUEST_ASSIGNED',
        title: 'New pickup assigned',
        message: `Pickup request ${requestLabel(reassigned)} was assigned to you.`,
        collectionRequestId: reassigned._id,
      },
    ];

    if (current.operatorId) {
      entries.push({
        userId: current.operatorId,
        type: 'REQUEST_REASSIGNED',
        title: 'Pickup reassigned',
        message: `Pickup request ${requestLabel(reassigned)} was reassigned to another operator.`,
        collectionRequestId: reassigned._id,
      });
    }

    await queueNotifications(entries);

    res.status(200).json({ request: await serializeOne(reassigned) });
  });

  /**
   * Approves a one-off override of the actual-vs-estimated weight guardrail
   * while the request is still awaiting collection. The operator capture
   * records the reason in the status history, so an unusually high final bill
   * always keeps an audit trail.
   */
  router.post('/:requestId/weight-override', ...adminOnly, async (req, res) => {
    const requestId = objectIdSchema.parse(req.params['requestId']);
    const { reason } = weightOverrideSchema.parse(req.body);
    const admin = req.user;

    if (!admin) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const id = toObjectId(requestId);
    const current = await CollectionRequestModel.findById(id).select('status').lean();

    if (!current) {
      throw new AppError('Collection request not found', {
        statusCode: 404,
        code: 'REQUEST_NOT_FOUND',
      });
    }

    if (!(ASSIGNABLE_STATUSES as readonly string[]).includes(current.status)) {
      throw new AppError(`A weight override cannot be approved from status ${current.status}`, {
        statusCode: 409,
        code: 'INVALID_REQUEST_STATUS',
        details: { status: current.status },
      });
    }

    const now = new Date();
    const updated = await CollectionRequestModel.findOneAndUpdate(
      { _id: id, status: current.status },
      {
        $set: {
          weightOverride: { approvedBy: admin._id, approvedAt: now, reason },
        },
        $push: {
          statusHistory: {
            status: current.status,
            changedAt: now,
            note: `Weight override approved: ${reason}`.slice(0, 500),
          },
        },
      },
      { returnDocument: 'after', runValidators: true },
    ).lean();

    if (!updated) {
      throw new AppError(
        'The request changed while approving the weight override; reload and try again',
        { statusCode: 409, code: 'REQUEST_CONFLICT' },
      );
    }

    res.status(200).json({
      request: await serializeOne(updated as unknown as CollectionRequestLike),
    });
  });

  /**
   * Admin cancel: only before collection has started (REQUESTED, APPROVED or
   * SCHEDULED). The status filter is part of the atomic update, mirroring the
   * customer cancel rule in collection-requests.ts.
   */
  router.post('/:requestId/cancel', ...adminOnly, async (req, res) => {
    const requestId = objectIdSchema.parse(req.params['requestId']);
    const input = adminCancelSchema.parse(req.body ?? {});
    const id = toObjectId(requestId);
    const now = new Date();

    const updated = await CollectionRequestModel.findOneAndUpdate(
      { _id: id, status: { $in: CANCELLABLE_STATUSES } },
      {
        $set: {
          status: 'CANCELLED',
          cancelledAt: now,
          ...(input.reason ? { cancellationReason: input.reason } : {}),
        },
        $push: {
          statusHistory: {
            status: 'CANCELLED',
            changedAt: now,
            note: input.reason ?? 'Cancelled by administrator',
          },
        },
      },
      { returnDocument: 'after', runValidators: true },
    ).lean();

    if (!updated) {
      const existing = await CollectionRequestModel.findById(id).select('status').lean();
      if (!existing) {
        throw new AppError('Collection request not found', {
          statusCode: 404,
          code: 'REQUEST_NOT_FOUND',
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

    const cancelled = updated as unknown as CollectionRequestLike;
    await queueNotifications([
      {
        userId: cancelled.customerId,
        type: 'REQUEST_CANCELLED',
        title: 'Pickup request cancelled',
        message: `Request ${requestLabel(cancelled)} was cancelled by EcoTrash admin${
          input.reason ? `: ${input.reason}` : '.'
        }`,
        collectionRequestId: cancelled._id,
      },
      ...(cancelled.operatorId
        ? [
            {
              userId: cancelled.operatorId,
              type: 'REQUEST_CANCELLED' as const,
              title: 'Pickup request cancelled',
              message: `Request ${requestLabel(cancelled)} was cancelled by EcoTrash admin.`,
              collectionRequestId: cancelled._id,
            },
          ]
        : []),
    ]);

    res.status(200).json({ request: await serializeOne(cancelled) });
  });

  /** Revokes a weight override before collection starts. */
  router.delete('/:requestId/weight-override', ...adminOnly, async (req, res) => {
    const requestId = objectIdSchema.parse(req.params['requestId']);
    const id = toObjectId(requestId);
    const current = await CollectionRequestModel.findById(id)
      .select('status weightOverride')
      .lean();

    if (!current) {
      throw new AppError('Collection request not found', {
        statusCode: 404,
        code: 'REQUEST_NOT_FOUND',
      });
    }

    if (current.weightOverride === undefined) {
      throw new AppError('This request has no weight override', {
        statusCode: 404,
        code: 'WEIGHT_OVERRIDE_NOT_FOUND',
      });
    }

    if (!(ASSIGNABLE_STATUSES as readonly string[]).includes(current.status)) {
      throw new AppError(`A weight override cannot be revoked from status ${current.status}`, {
        statusCode: 409,
        code: 'INVALID_REQUEST_STATUS',
        details: { status: current.status },
      });
    }

    const now = new Date();
    const updated = await CollectionRequestModel.findOneAndUpdate(
      { _id: id, status: current.status, weightOverride: { $exists: true } },
      {
        $unset: { weightOverride: 1 },
        $push: {
          statusHistory: {
            status: current.status,
            changedAt: now,
            note: 'Weight override revoked by an administrator',
          },
        },
      },
      { returnDocument: 'after', runValidators: true },
    ).lean();

    if (!updated) {
      throw new AppError(
        'The request changed while revoking the weight override; reload and try again',
        { statusCode: 409, code: 'REQUEST_CONFLICT' },
      );
    }

    res.status(200).json({
      request: await serializeOne(updated as unknown as CollectionRequestLike),
    });
  });

  /**
   * Hard deletion is limited to requests with no collection or payment
   * history; anything else must stay for audit and must be rejected instead.
   */
  router.delete('/:requestId', ...adminOnly, async (req, res) => {
    const requestId = objectIdSchema.parse(req.params['requestId']);
    const id = toObjectId(requestId);

    const existing = await CollectionRequestModel.findById(id)
      .select('status collectedAt paymentStatus')
      .lean();

    if (!existing) {
      throw new AppError('Collection request not found', {
        statusCode: 404,
        code: 'REQUEST_NOT_FOUND',
      });
    }

    const [payment] = await Promise.all([PaymentModel.exists({ collectionRequestId: id })]);
    const hasCollectionHistory =
      existing.collectedAt !== undefined ||
      (COLLECTION_HISTORY_STATUSES as readonly string[]).includes(existing.status);
    const hasPaymentHistory = existing.paymentStatus !== 'UNPAID' || Boolean(payment);

    if (hasCollectionHistory || hasPaymentHistory) {
      throw new AppError(
        'This request has collection or payment history and cannot be deleted',
        { statusCode: 409, code: 'REQUEST_HAS_HISTORY' },
      );
    }

    await CollectionRequestModel.findByIdAndDelete(id);
    res.status(204).send();
  });

  return router;
}
