import { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import { requireAuth, requireRole, type AuthDependencies } from '../middleware/auth.js';
import { CollectionRequestModel } from '../models/collection-request.js';
import { RecyclingCenterModel } from '../models/recycling-center.js';
import type { RecyclingCenter } from '../models/recycling-center.js';
import { ServiceAreaModel } from '../models/service-area.js';
import { UserProfileModel } from '../models/user-profile.js';
import { WasteCategoryModel } from '../models/waste-category.js';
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

type RecyclingCenterLike = RecyclingCenter & { _id: Types.ObjectId };

export interface RecyclingCenterRouterOptions {
  authDependencies: AuthDependencies;
}

const codeSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .transform((value) => value.toUpperCase())
  .pipe(z.string().regex(/^[A-Z0-9][A-Z0-9_-]*$/, 'code may only contain letters, digits, "_" and "-"'));

const phoneSchema = z.string().trim().regex(/^\+?[1-9]\d{1,14}$/, 'must be a valid international phone number');
const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'must be a valid email address');

const createCenterSchema = z
  .object({
    name: z.string().trim().min(1).max(160),
    code: codeSchema,
    serviceAreaId: objectIdSchema,
    address: z.string().trim().min(1).max(500),
    contactPhone: phoneSchema.optional(),
    contactEmail: emailSchema.optional(),
    capacityKgPerDay: z.number().min(0).optional(),
    acceptedCategoryIds: z.array(objectIdSchema).max(500).default([]),
    isActive: z.boolean().default(true),
  })
  .strict();

const updateCenterSchema = z
  .object({
    name: z.string().trim().min(1).max(160).optional(),
    code: codeSchema.optional(),
    serviceAreaId: objectIdSchema.optional(),
    address: z.string().trim().min(1).max(500).optional(),
    contactPhone: phoneSchema.nullable().optional(),
    contactEmail: emailSchema.nullable().optional(),
    capacityKgPerDay: z.number().min(0).nullable().optional(),
    acceptedCategoryIds: z.array(objectIdSchema).max(500).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field is required',
  });

const listQuerySchema = z.object({
  serviceAreaId: objectIdSchema.optional(),
  categoryId: objectIdSchema.optional(),
  isActive: booleanQuerySchema.optional(),
  q: z.string().trim().max(120).optional(),
  sort: z
    .enum(['name', 'code', 'capacityKgPerDay', 'isActive', 'createdAt', 'updatedAt'])
    .optional(),
  order: sortOrderSchema,
});

/**
 * Anonymous catalogue reads get only publicly useful center data. Contact
 * details and capacity are internal operational data and are returned only on
 * the ADMIN-only mounts.
 */
export function toPublicRecyclingCenter(
  center: RecyclingCenterLike,
  options: { includeInternalFields?: boolean } = {},
) {
  return {
    id: String(center._id),
    name: center.name,
    code: center.code,
    serviceAreaId: String(center.serviceAreaId),
    address: center.address,
    acceptedCategoryIds: center.acceptedCategoryIds.map((id) => String(id)),
    isActive: center.isActive,
    ...(options.includeInternalFields
      ? {
          contactPhone: center.contactPhone ?? null,
          contactEmail: center.contactEmail ?? null,
          capacityKgPerDay: center.capacityKgPerDay ?? null,
        }
      : {}),
    createdAt: center.createdAt,
    updatedAt: center.updatedAt,
  };
}

/** ADMIN mounts run requireRole first, so req.user is present only there. */
function isAdminRequest(req: { user?: { role: string } }): boolean {
  return req.user?.role === 'ADMIN';
}

async function assertServiceAreaExists(serviceAreaId: string): Promise<void> {
  if (!(await ServiceAreaModel.exists({ _id: toObjectId(serviceAreaId) }))) {
    throw new AppError('Service area not found', {
      statusCode: 400,
      code: 'INVALID_SERVICE_AREA',
    });
  }
}

async function assertCategoriesExist(categoryIds: readonly string[]): Promise<void> {
  if (categoryIds.length === 0) {
    return;
  }

  const uniqueIds = [...new Set(categoryIds)];
  const found = await WasteCategoryModel.countDocuments({
    _id: { $in: uniqueIds.map((id) => toObjectId(id)) },
  });

  if (found !== uniqueIds.length) {
    throw new AppError('One or more waste categories do not exist', {
      statusCode: 400,
      code: 'INVALID_CATEGORY',
    });
  }
}

export function createRecyclingCenterRouter({
  authDependencies,
}: RecyclingCenterRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(authDependencies);
  const adminOnly = [authenticate, requireRole('ADMIN')] as const;

  router.get('/', async (req, res) => {
    const admin = isAdminRequest(req);
    const pagination = parsePagination(req.query);
    const filters = listQuerySchema.parse(req.query);
    // Anonymous callers only see active centers; the ADMIN alias keeps the
    // management view with inactive rows and the isActive filter.
    const query: Record<string, unknown> = admin ? {} : { isActive: true };

    if (filters.serviceAreaId !== undefined) {
      query['serviceAreaId'] = toObjectId(filters.serviceAreaId);
    }
    if (filters.categoryId !== undefined) {
      query['acceptedCategoryIds'] = toObjectId(filters.categoryId);
    }
    if (admin && filters.isActive !== undefined) {
      query['isActive'] = filters.isActive;
    }
    if (filters.q !== undefined) {
      const pattern = new RegExp(escapeRegExp(filters.q), 'i');
      query['$or'] = [{ name: pattern }, { code: pattern }, { address: pattern }];
    }

    const [centers, total] = await Promise.all([
      RecyclingCenterModel.find(query)
        .sort(buildSort(filters.sort, filters.order, { isActive: -1, name: 1, _id: 1 }))
        .skip(pagination.skip)
        .limit(pagination.limit)
        .lean(),
      RecyclingCenterModel.countDocuments(query),
    ]);

    res.status(200).json({
      recyclingCenters: centers.map((center) =>
        toPublicRecyclingCenter(center as RecyclingCenterLike, {
          includeInternalFields: admin,
        }),
      ),
      pagination: paginationMeta(pagination, total),
    });
  });

  router.get('/active', async (_req, res) => {
    const centers = await RecyclingCenterModel.find({ isActive: true })
      .sort({ name: 1, _id: 1 })
      .lean();

    res.status(200).json({
      recyclingCenters: centers.map((center) => toPublicRecyclingCenter(center as RecyclingCenterLike)),
    });
  });

  router.get('/:centerId', async (req, res) => {
    const admin = isAdminRequest(req);
    const centerId = objectIdSchema.parse(req.params['centerId']);
    const center = await RecyclingCenterModel.findOne({
      _id: centerId,
      ...(admin ? {} : { isActive: true }),
    }).lean();

    if (!center) {
      throw new AppError('Recycling center not found', {
        statusCode: 404,
        code: 'RECYCLING_CENTER_NOT_FOUND',
      });
    }

    res.status(200).json({
      recyclingCenter: toPublicRecyclingCenter(center as RecyclingCenterLike, {
        includeInternalFields: admin,
      }),
    });
  });

  router.post('/', ...adminOnly, async (req, res) => {
    const input = createCenterSchema.parse(req.body);
    await Promise.all([
      assertServiceAreaExists(input.serviceAreaId),
      assertCategoriesExist(input.acceptedCategoryIds),
    ]);

    const center = await RecyclingCenterModel.create({
      name: input.name,
      code: input.code,
      serviceAreaId: toObjectId(input.serviceAreaId),
      address: input.address,
      acceptedCategoryIds: input.acceptedCategoryIds.map((id) => toObjectId(id)),
      isActive: input.isActive,
      ...(input.contactPhone !== undefined ? { contactPhone: input.contactPhone } : {}),
      ...(input.contactEmail !== undefined ? { contactEmail: input.contactEmail } : {}),
      ...(input.capacityKgPerDay !== undefined
        ? { capacityKgPerDay: input.capacityKgPerDay }
        : {}),
    });

    res.status(201).json({
      recyclingCenter: toPublicRecyclingCenter(center as RecyclingCenterLike, {
        includeInternalFields: true,
      }),
    });
  });

  router.patch('/:centerId', ...adminOnly, async (req, res) => {
    const centerId = objectIdSchema.parse(req.params['centerId']);
    const input = updateCenterSchema.parse(req.body);

    if (input.serviceAreaId !== undefined) {
      await assertServiceAreaExists(input.serviceAreaId);
    }
    if (input.acceptedCategoryIds !== undefined) {
      await assertCategoriesExist(input.acceptedCategoryIds);
    }

    const update: Record<string, unknown> = {};
    const unset: Record<string, 1> = {};

    for (const field of ['name', 'code', 'address', 'isActive'] as const) {
      if (input[field] !== undefined) {
        update[field] = input[field];
      }
    }
    if (input.serviceAreaId !== undefined) {
      update['serviceAreaId'] = toObjectId(input.serviceAreaId);
    }
    if (input.acceptedCategoryIds !== undefined) {
      update['acceptedCategoryIds'] = input.acceptedCategoryIds.map((id) => toObjectId(id));
    }
    for (const field of ['contactPhone', 'contactEmail', 'capacityKgPerDay'] as const) {
      const value = input[field];
      if (value === null) {
        unset[field] = 1;
      } else if (value !== undefined) {
        update[field] = value;
      }
    }

    const center = await RecyclingCenterModel.findByIdAndUpdate(
      centerId,
      {
        $set: update,
        ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
      },
      { returnDocument: 'after', runValidators: true },
    ).lean();

    if (!center) {
      throw new AppError('Recycling center not found', {
        statusCode: 404,
        code: 'RECYCLING_CENTER_NOT_FOUND',
      });
    }

    res.status(200).json({
      recyclingCenter: toPublicRecyclingCenter(center as RecyclingCenterLike, {
        includeInternalFields: true,
      }),
    });
  });

  router.delete('/:centerId', ...adminOnly, async (req, res) => {
    const centerId = objectIdSchema.parse(req.params['centerId']);
    const id = new Types.ObjectId(centerId);

    const [profiles, requests] = await Promise.all([
      UserProfileModel.exists({ recyclingCenterId: id }),
      CollectionRequestModel.exists({
        $or: [{ recyclingCenterId: id }, { 'items.recyclingCenterId': id }],
      }),
    ]);

    if (profiles || requests) {
      throw new AppError(
        'Recycling center is still referenced; deactivate it instead of deleting it',
        { statusCode: 409, code: 'RECYCLING_CENTER_IN_USE' },
      );
    }

    const center = await RecyclingCenterModel.findByIdAndDelete(id);
    if (!center) {
      throw new AppError('Recycling center not found', {
        statusCode: 404,
        code: 'RECYCLING_CENTER_NOT_FOUND',
      });
    }

    res.status(204).send();
  });

  return router;
}
