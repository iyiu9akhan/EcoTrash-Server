import { Router } from 'express';
import mongoose, { Types } from 'mongoose';
import { z } from 'zod';
import type { Auth } from '../auth/better-auth.js';
import { AppError } from '../errors/app-error.js';
import { requireAuth, requireRole, type AuthDependencies } from '../middleware/auth.js';
import { CollectionRequestModel } from '../models/collection-request.js';
import { RecyclingCenterModel } from '../models/recycling-center.js';
import { ServiceAreaModel } from '../models/service-area.js';
import { UserProfileModel } from '../models/user-profile.js';
import {
  findAuthUserIdsByNameOrEmail,
  getAuthUserIdentities,
  updateAuthUserName,
} from '../utils/auth-users.js';
import { toPublicUser } from '../utils/users.js';
import {
  booleanQuerySchema,
  buildSort,
  escapeRegExp,
  objectIdSchema,
  paginationMeta,
  parsePagination,
  sortOrderSchema,
  toObjectId,
} from '../utils/validation.js';

export interface OperatorRouterOptions {
  auth: Auth;
  authDependencies: AuthDependencies;
}

const phoneSchema = z
  .string()
  .trim()
  .regex(/^\+?[1-9]\d{1,14}$/, 'must be a valid international phone number');

const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'must be a valid email address');

const createOperatorSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    email: emailSchema,
    password: z.string().min(8, 'password must be at least 8 characters').max(128),
    phone: phoneSchema,
    serviceAreaId: objectIdSchema.optional(),
    recyclingCenterId: objectIdSchema.optional(),
  })
  .strict();

const updateOperatorSchema = z
  .object({
    // The full name lives on the Better Auth user record; updating it here
    // writes through to that record (see the PATCH handler).
    name: z.string().trim().min(1).max(120).optional(),
    phone: phoneSchema.nullable().optional(),
    serviceAreaId: objectIdSchema.nullable().optional(),
    recyclingCenterId: objectIdSchema.nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field is required',
  });

const listQuerySchema = z.object({
  isActive: booleanQuerySchema.optional(),
  serviceAreaId: objectIdSchema.optional(),
  recyclingCenterId: objectIdSchema.optional(),
  q: z.string().trim().max(120).optional(),
  sort: z.enum(['phone', 'isActive', 'createdAt', 'updatedAt']).optional(),
  order: sortOrderSchema,
});

async function assertAssignments(
  serviceAreaId: string | null | undefined,
  recyclingCenterId: string | null | undefined,
): Promise<void> {
  const areaId = serviceAreaId === undefined || serviceAreaId === null ? undefined : serviceAreaId;
  const centerId =
    recyclingCenterId === undefined || recyclingCenterId === null ? undefined : recyclingCenterId;

  const [area, center] = await Promise.all([
    areaId !== undefined ? ServiceAreaModel.findById(toObjectId(areaId)).lean() : null,
    centerId !== undefined
      ? RecyclingCenterModel.findById(toObjectId(centerId)).lean()
      : null,
  ]);

  if (areaId !== undefined && !area) {
    throw new AppError('Service area not found', {
      statusCode: 400,
      code: 'INVALID_SERVICE_AREA',
    });
  }

  if (centerId !== undefined && !center) {
    throw new AppError('Recycling center not found', {
      statusCode: 400,
      code: 'INVALID_RECYCLING_CENTER',
    });
  }

  if (area && center && String(center.serviceAreaId) !== String(area._id)) {
    throw new AppError('The recycling center does not belong to the selected service area', {
      statusCode: 400,
      code: 'AREA_CENTER_MISMATCH',
    });
  }
}

type OperatorProfileLike = ReturnType<typeof toPublicUser> & { authUserId: string };

/** Adds the Better Auth name/email (null when the auth row cannot be found). */
async function withIdentity<T extends OperatorProfileLike>(
  operator: T,
): Promise<T & { name: string | null; email: string | null }> {
  const identities = await getAuthUserIdentities([operator.authUserId]);
  const identity = identities.get(operator.authUserId);
  return {
    ...operator,
    name: identity?.name ?? null,
    email: identity?.email ?? null,
  };
}

async function withIdentities<T extends OperatorProfileLike>(
  operators: readonly T[],
): Promise<Array<T & { name: string | null; email: string | null }>> {
  const identities = await getAuthUserIdentities(operators.map((op) => op.authUserId));
  return operators.map((operator) => ({
    ...operator,
    name: identities.get(operator.authUserId)?.name ?? null,
    email: identities.get(operator.authUserId)?.email ?? null,
  }));
}

export function createOperatorRouter({
  auth,
  authDependencies,
}: OperatorRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(authDependencies);
  const adminOnly = [authenticate, requireRole('ADMIN')] as const;

  router.get('/', ...adminOnly, async (req, res) => {
    const pagination = parsePagination(req.query);
    const filters = listQuerySchema.parse(req.query);
    const query: Record<string, unknown> = { role: 'OPERATOR' };

    if (filters.isActive !== undefined) {
      query['isActive'] = filters.isActive;
    }
    if (filters.serviceAreaId !== undefined) {
      query['serviceAreaId'] = toObjectId(filters.serviceAreaId);
    }
    if (filters.recyclingCenterId !== undefined) {
      query['recyclingCenterId'] = toObjectId(filters.recyclingCenterId);
    }
    if (filters.q !== undefined) {
      // Operator names and emails live in Better Auth's user collection, so
      // resolve matching auth users first, then match profiles by phone,
      // auth id, or one of those auth ids.
      const pattern = new RegExp(escapeRegExp(filters.q), 'i');
      const matchedAuthUserIds = await findAuthUserIdsByNameOrEmail(pattern);
      query['$or'] = [
        { phone: pattern },
        { authUserId: pattern },
        ...(matchedAuthUserIds.length > 0
          ? [{ authUserId: { $in: matchedAuthUserIds } }]
          : []),
      ];
    }

    const [operators, total] = await Promise.all([
      UserProfileModel.find(query)
        .sort(
          buildSort(filters.sort, filters.order, { isActive: -1, createdAt: -1, _id: 1 }),
        )
        .skip(pagination.skip)
        .limit(pagination.limit),
      UserProfileModel.countDocuments(query),
    ]);

    res.status(200).json({
      operators: await withIdentities(operators.map(toPublicUser)),
      pagination: paginationMeta(pagination, total),
    });
  });

  router.get('/:operatorId', ...adminOnly, async (req, res) => {
    const operatorId = objectIdSchema.parse(req.params['operatorId']);
    const operator = await UserProfileModel.findOne({
      _id: operatorId,
      role: 'OPERATOR',
    });

    if (!operator) {
      throw new AppError('Operator not found', {
        statusCode: 404,
        code: 'OPERATOR_NOT_FOUND',
      });
    }

    // Collection statistics + most recent assigned requests, derived from the
    // immutable assignment on each request (operatorId).
    const [assignedRequests, weightRows] = await Promise.all([
      CollectionRequestModel.find({ operatorId: operator._id })
        .select('requestNumber status paymentStatus createdAt scheduledAt collectedAt estimatedTotal finalAmount')
        .sort({ createdAt: -1, _id: -1 })
        .limit(20)
        .lean(),
      CollectionRequestModel.aggregate([
        { $match: { operatorId: operator._id } },
        { $unwind: '$items' },
        {
          $group: {
            _id: null,
            collectedWeightKg: { $sum: { $ifNull: ['$items.actualWeightKg', 0] } },
            recyclableWeightKg: { $sum: { $ifNull: ['$items.recyclableWeightKg', 0] } },
            nonRecyclableWeightKg: { $sum: { $ifNull: ['$items.nonRecyclableWeightKg', 0] } },
          },
        },
      ]),
    ]);
    const assignedCount = await CollectionRequestModel.countDocuments({
      operatorId: operator._id,
    });
    const completedCount = await CollectionRequestModel.countDocuments({
      operatorId: operator._id,
      status: 'COMPLETED',
    });
    const weights = weightRows[0] ?? {};
    const rounded = (v: unknown) => Math.round(Number(v ?? 0) * 1000) / 1000;

    res.status(200).json({
      user: await withIdentity(toPublicUser(operator)),
      statistics: {
        assignedRequests: assignedCount,
        completedRequests: completedCount,
        collectedWeightKg: rounded(weights['collectedWeightKg']),
        recyclableWeightKg: rounded(weights['recyclableWeightKg']),
        nonRecyclableWeightKg: rounded(weights['nonRecyclableWeightKg']),
      },
      assignedRequests: assignedRequests.map((request) => ({
        id: String(request._id),
        requestNumber: request.requestNumber ?? null,
        status: request.status,
        paymentStatus: request.paymentStatus,
        createdAt: request.createdAt,
        scheduledAt: request.scheduledAt ?? null,
        collectedAt: request.collectedAt ?? null,
        estimatedTotal: request.estimatedTotal ?? 0,
        finalAmount: request.finalAmount ?? null,
      })),
    });
  });

  // Only an ADMIN can create an OPERATOR. The public Better Auth sign-up
  // endpoint always creates CUSTOMER profiles via the database hook.
  router.post('/', ...adminOnly, async (req, res) => {
    const input = createOperatorSchema.parse(req.body);
    await assertAssignments(input.serviceAreaId, input.recyclingCenterId);

    // Passing phone satisfies the sign-up hook's email/password phone rule;
    // it is normalized there and copied to the profile below as before.
    const created = await auth.api.signUpEmail({
      body: {
        name: input.name,
        email: input.email,
        password: input.password,
        phone: input.phone,
      },
    });

    const assignments: Record<string, unknown> = { role: 'OPERATOR' };
    if (input.phone !== undefined) {
      assignments['phone'] = input.phone;
    }
    if (input.serviceAreaId !== undefined) {
      assignments['serviceAreaId'] = new Types.ObjectId(input.serviceAreaId);
    }
    if (input.recyclingCenterId !== undefined) {
      assignments['recyclingCenterId'] = new Types.ObjectId(input.recyclingCenterId);
    }

    const profile = await UserProfileModel.findOneAndUpdate(
      { authUserId: created.user.id },
      { $set: assignments },
      { upsert: true, returnDocument: 'after', runValidators: true, setDefaultsOnInsert: true },
    );

    if (!profile) {
      throw new AppError('Failed to create the operator profile', {
        statusCode: 500,
        code: 'OPERATOR_PROFILE_CREATION_FAILED',
      });
    }

    const enriched = await withIdentity(toPublicUser(profile));
    res.status(201).json({
      user: {
        ...enriched,
        name: enriched.name ?? input.name,
        email: enriched.email ?? input.email,
      },
    });
  });

  router.patch('/:operatorId', ...adminOnly, async (req, res) => {
    const operatorId = objectIdSchema.parse(req.params['operatorId']);
    const input = updateOperatorSchema.parse(req.body);

    const operator = await UserProfileModel.findOne({
      _id: operatorId,
      role: 'OPERATOR',
    });

    if (!operator) {
      throw new AppError('Operator not found', {
        statusCode: 404,
        code: 'OPERATOR_NOT_FOUND',
      });
    }

    // Validate the resulting assignment pair, not just the fields supplied in
    // this request, so a center can never end up outside its operator's area.
    const nextServiceAreaId =
      input.serviceAreaId !== undefined
        ? input.serviceAreaId
        : operator.serviceAreaId
          ? String(operator.serviceAreaId)
          : null;
    const nextRecyclingCenterId =
      input.recyclingCenterId !== undefined
        ? input.recyclingCenterId
        : operator.recyclingCenterId
          ? String(operator.recyclingCenterId)
          : null;

    await assertAssignments(nextServiceAreaId, nextRecyclingCenterId);

    // The name is stored on the Better Auth user record, not the profile.
    if (input.name !== undefined) {
      const updatedName = await updateAuthUserName(operator.authUserId, input.name);
      if (!updatedName) {
        throw new AppError('Failed to update the operator name', {
          statusCode: 500,
          code: 'OPERATOR_NAME_UPDATE_FAILED',
        });
      }
    }

    const update: Record<string, unknown> = {};
    const unset: Record<string, 1> = {};

    if (input.phone !== undefined) {
      if (input.phone === null) {
        unset['phone'] = 1;
      } else {
        update['phone'] = input.phone;
      }
    }
    if (input.serviceAreaId !== undefined) {
      if (input.serviceAreaId === null) {
        unset['serviceAreaId'] = 1;
      } else {
        update['serviceAreaId'] = toObjectId(input.serviceAreaId);
      }
    }
    if (input.recyclingCenterId !== undefined) {
      if (input.recyclingCenterId === null) {
        unset['recyclingCenterId'] = 1;
      } else {
        update['recyclingCenterId'] = toObjectId(input.recyclingCenterId);
      }
    }
    if (input.isActive !== undefined) {
      update['isActive'] = input.isActive;
    }

    const updated = await UserProfileModel.findByIdAndUpdate(
      operator._id,
      {
        $set: update,
        ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
      },
      { returnDocument: 'after', runValidators: true },
    );

    if (!updated) {
      throw new AppError('Operator not found', {
        statusCode: 404,
        code: 'OPERATOR_NOT_FOUND',
      });
    }

    res.status(200).json({ user: await withIdentity(toPublicUser(updated)) });
  });

  // Unused operators (no assigned requests) are hard-deleted; operators with
  // collection records are only deactivated so history stays intact.
  router.delete('/:operatorId', ...adminOnly, async (req, res) => {
    const operatorId = objectIdSchema.parse(req.params['operatorId']);

    const operator = await UserProfileModel.findOne({
      _id: operatorId,
      role: 'OPERATOR',
    }).lean();

    if (!operator) {
      throw new AppError('Operator not found', {
        statusCode: 404,
        code: 'OPERATOR_NOT_FOUND',
      });
    }

    const assignedCount = await CollectionRequestModel.countDocuments({
      operatorId: operator._id,
    });

    if (assignedCount > 0) {
      const deactivated = await UserProfileModel.findByIdAndUpdate(
        operator._id,
        { $set: { isActive: false } },
        { returnDocument: 'after' },
      );
      res.status(200).json({
        deleted: false,
        deactivated: true,
        user: await withIdentity(
          deactivated ? toPublicUser(deactivated) : toPublicUser(operator as never),
        ),
      });
      return;
    }

    await UserProfileModel.deleteOne({ _id: operator._id });

    // Best-effort cleanup of the linked Better Auth identity so the same
    // email can be registered again. The profile deletion above is the
    // authoritative removal; a missing auth row is not an error.
    try {
      const db = mongoose.connection.db;
      if (db) {
        const idVariants: unknown[] = [operator.authUserId];
        if (/^[a-f\d]{24}$/i.test(operator.authUserId)) {
          idVariants.push(new Types.ObjectId(operator.authUserId));
        }
        const idFilter = (field: string): Record<string, unknown> => ({
          [field]: { $in: idVariants },
        });
        await db.collection('user').deleteMany(idFilter('_id') as never);
        await db.collection('session').deleteMany(idFilter('userId') as never);
        await db.collection('account').deleteMany(idFilter('userId') as never);
      }
    } catch {
      // Identity cleanup is best effort; the operator profile is already gone.
    }

    res.status(200).json({ deleted: true, deactivated: false, operatorId: String(operator._id) });
  });

  return router;
}
