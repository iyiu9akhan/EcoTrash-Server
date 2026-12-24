import { Router } from 'express';
import { z } from 'zod';
import { Types } from 'mongoose';
import { AppError } from '../errors/app-error.js';
import { requireAuth, requireRole, type AuthDependencies } from '../middleware/auth.js';
import { CollectionRequestModel } from '../models/collection-request.js';
import { RecyclingCenterModel } from '../models/recycling-center.js';
import { WasteCategoryModel } from '../models/waste-category.js';
import type { WasteCategory } from '../models/waste-category.js';
import type { UploadIntegration } from '../services/cloudinary.js';
import { resolveCompletedUpload } from '../services/upload-intents.js';
import {
  booleanQuerySchema,
  buildSort,
  escapeRegExp,
  objectIdSchema,
  paginationMeta,
  parsePagination,
  sortOrderSchema,
} from '../utils/validation.js';

type CategoryLike = WasteCategory & { _id: Types.ObjectId };

export interface CategoryRouterOptions {
  authDependencies: AuthDependencies;
  uploadIntegration?: UploadIntegration;
}

const imageFields = {
  image: z.string().trim().min(1).max(2048).optional(),
  imagePublicId: z.string().trim().min(1).max(512).optional(),
};

const createCategorySchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(2000).optional(),
    acceptedExamples: z.string().trim().max(2000).optional(),
    pricePerKg: z.number().min(0).max(1_000_000),
    isActive: z.boolean().default(true),
    ...imageFields,
  })
  .strict()
  .refine((value) => value.image !== undefined || value.imagePublicId !== undefined, {
    message: 'image or imagePublicId is required',
    path: ['image'],
  });

const updateCategorySchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(2000).optional(),
    acceptedExamples: z.string().trim().max(2000).optional(),
    pricePerKg: z.number().min(0).max(1_000_000).optional(),
    isActive: z.boolean().optional(),
    ...imageFields,
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field is required',
  });

const listQuerySchema = z.object({
  isActive: booleanQuerySchema.optional(),
  q: z.string().trim().max(120).optional(),
  sort: z.enum(['name', 'pricePerKg', 'isActive', 'createdAt', 'updatedAt']).optional(),
  order: sortOrderSchema,
});

/**
 * Unauthenticated catalogue reads get the minimal customer-facing shape.
 * Admin-only mounts (`/api/admin/categories`) additionally receive internal
 * fields such as the Cloudinary public id used by the management screens.
 */
export function toPublicCategory(
  category: CategoryLike,
  options: { includeAdminFields?: boolean } = {},
) {
  return {
    id: String(category._id),
    name: category.name,
    description: category.description ?? null,
    acceptedExamples: category.acceptedExamples ?? null,
    image: category.image,
    pricePerKg: category.pricePerKg,
    isActive: category.isActive,
    ...(options.includeAdminFields ? { imagePublicId: category.imagePublicId ?? null } : {}),
    createdAt: category.createdAt,
    updatedAt: category.updatedAt,
  };
}

/** ADMIN mounts run requireRole first, so req.user is present only there. */
function isAdminRequest(req: { user?: { role: string } }): boolean {
  return req.user?.role === 'ADMIN';
}

/**
 * Explicit allowlist for PATCH /api/categories/:id. Only keys that were really
 * sent end up in the `$set`, so an omitted (or undefined) isActive can never
 * overwrite the stored value with false.
 */
export function buildCategoryUpdate(
  input: z.infer<typeof updateCategorySchema>,
): Record<string, unknown> {
  const update: Record<string, unknown> = {};

  for (const field of ['name', 'description', 'acceptedExamples', 'pricePerKg', 'isActive'] as const) {
    if (input[field] !== undefined) {
      update[field] = input[field];
    }
  }

  return update;
}

/**
 * Accepts only images the server can vouch for:
 * - a local static path (`/images/...`) for seeded/development assets,
 * - a public id from a completed upload intent owned by the caller,
 * - or a Cloudinary URL that exactly matches such an intent.
 * Arbitrary remote URLs are rejected.
 */
async function resolveCategoryImage(
  input: { image?: string | undefined; imagePublicId?: string | undefined },
  ownerId: string,
  uploadIntegration: UploadIntegration | undefined,
): Promise<{ image: string; imagePublicId?: string }> {
  if (input.imagePublicId !== undefined) {
    const resolved = await resolveCompletedUpload({
      ownerId,
      purposes: ['WASTE_CATEGORY_IMAGE'],
      publicId: input.imagePublicId,
      ...(input.image !== undefined ? { url: input.image } : {}),
      ...(uploadIntegration ? { uploadIntegration } : {}),
    });
    return { image: resolved.secureUrl, imagePublicId: resolved.publicId };
  }

  if (input.image === undefined) {
    throw new AppError('image or imagePublicId is required', {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
  }

  // Local static assets are not remote URLs and cannot be used to inject a
  // third-party tracker or an attacker-controlled host.
  if (
    input.image.startsWith('/') &&
    !input.image.startsWith('//') &&
    !input.image.includes('..') &&
    !input.image.includes('\\') &&
    !/[\u0000-\u001f\u007f]/.test(input.image)
  ) {
    return { image: input.image };
  }

  const resolved = await resolveCompletedUpload({
    ownerId,
    purposes: ['WASTE_CATEGORY_IMAGE'],
    url: input.image,
    ...(uploadIntegration ? { uploadIntegration } : {}),
  });

  return { image: resolved.secureUrl, imagePublicId: resolved.publicId };
}

export function createCategoryRouter({
  authDependencies,
  uploadIntegration,
}: CategoryRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(authDependencies);
  const adminOnly = [authenticate, requireRole('ADMIN')] as const;

  router.get('/', async (req, res) => {
    const admin = isAdminRequest(req);
    const pagination = parsePagination(req.query);
    const filters = listQuerySchema.parse(req.query);
    // Anonymous callers only ever see active catalogue entries; the ADMIN
    // alias keeps the full management view (including inactive rows).
    const query: Record<string, unknown> = admin ? {} : { isActive: true };

    if (admin && filters.isActive !== undefined) {
      query['isActive'] = filters.isActive;
    }
    if (filters.q !== undefined) {
      query['name'] = new RegExp(escapeRegExp(filters.q), 'i');
    }

    const [categories, total] = await Promise.all([
      WasteCategoryModel.find(query)
        .sort(buildSort(filters.sort, filters.order, { isActive: -1, name: 1, _id: 1 }))
        .skip(pagination.skip)
        .limit(pagination.limit)
        .lean(),
      WasteCategoryModel.countDocuments(query),
    ]);

    res.status(200).json({
      categories: categories.map((category) =>
        toPublicCategory(category as CategoryLike, { includeAdminFields: admin }),
      ),
      pagination: paginationMeta(pagination, total),
    });
  });

  router.get('/active', async (_req, res) => {
    const categories = await WasteCategoryModel.find({ isActive: true })
      .sort({ name: 1, _id: 1 })
      .lean();

    res.status(200).json({
      categories: categories.map((category) => toPublicCategory(category as CategoryLike)),
    });
  });

  router.get('/:categoryId', async (req, res) => {
    const admin = isAdminRequest(req);
    const categoryId = objectIdSchema.parse(req.params['categoryId']);
    const category = await WasteCategoryModel.findOne({
      _id: categoryId,
      ...(admin ? {} : { isActive: true }),
    }).lean();

    if (!category) {
      throw new AppError('Waste category not found', {
        statusCode: 404,
        code: 'CATEGORY_NOT_FOUND',
      });
    }

    res.status(200).json({
      category: toPublicCategory(category as CategoryLike, { includeAdminFields: admin }),
    });
  });

  router.post('/', ...adminOnly, async (req, res) => {
    const input = createCategorySchema.parse(req.body);
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const image = await resolveCategoryImage(input, String(user._id), uploadIntegration);

    const category = await WasteCategoryModel.create({
      name: input.name,
      pricePerKg: input.pricePerKg,
      isActive: input.isActive,
      image: image.image,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.acceptedExamples !== undefined
        ? { acceptedExamples: input.acceptedExamples }
        : {}),
      ...(image.imagePublicId !== undefined ? { imagePublicId: image.imagePublicId } : {}),
    });

    res.status(201).json({
      category: toPublicCategory(category as CategoryLike, { includeAdminFields: true }),
    });
  });

  router.patch('/:categoryId', ...adminOnly, async (req, res) => {
    const categoryId = objectIdSchema.parse(req.params['categoryId']);
    const input = updateCategorySchema.parse(req.body);
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const update = buildCategoryUpdate(input);

    if (input.image !== undefined || input.imagePublicId !== undefined) {
      Object.assign(update, await resolveCategoryImage(input, String(user._id), uploadIntegration));
    }

    // Old-asset cleanup is keyed only on a Cloudinary image replacement:
    // toggling isActive (or editing any other field) never deletes an image.
    const previousPublicId =
      typeof update['imagePublicId'] === 'string'
        ? (await WasteCategoryModel.findById(categoryId).select('imagePublicId').lean())
            ?.imagePublicId
        : undefined;

    const category = await WasteCategoryModel.findByIdAndUpdate(
      categoryId,
      { $set: update },
      { returnDocument: 'after', runValidators: true },
    ).lean();

    if (!category) {
      throw new AppError('Waste category not found', {
        statusCode: 404,
        code: 'CATEGORY_NOT_FOUND',
      });
    }

    const nextPublicId = update['imagePublicId'];
    if (
      uploadIntegration !== undefined &&
      previousPublicId !== undefined &&
      typeof nextPublicId === 'string' &&
      nextPublicId !== previousPublicId &&
      !(await WasteCategoryModel.exists({ imagePublicId: previousPublicId }))
    ) {
      // Best effort after the committed update: a Cloudinary hiccup can never
      // fail the edit or change isActive.
      await uploadIntegration.adminClient.deleteImage?.(previousPublicId).catch(() => undefined);
    }

    res.status(200).json({
      category: toPublicCategory(category as CategoryLike, { includeAdminFields: true }),
    });
  });

  router.delete('/:categoryId', ...adminOnly, async (req, res) => {
    const categoryId = objectIdSchema.parse(req.params['categoryId']);
    const id = new Types.ObjectId(categoryId);

    const [centers, requests] = await Promise.all([
      RecyclingCenterModel.exists({ acceptedCategoryIds: id }),
      CollectionRequestModel.exists({ 'items.categoryId': id }),
    ]);

    if (centers || requests) {
      throw new AppError(
        'Waste category is still referenced; deactivate it instead of deleting it',
        { statusCode: 409, code: 'CATEGORY_IN_USE' },
      );
    }

    const category = await WasteCategoryModel.findByIdAndDelete(id);

    if (!category) {
      throw new AppError('Waste category not found', {
        statusCode: 404,
        code: 'CATEGORY_NOT_FOUND',
      });
    }

    res.status(204).send();
  });

  return router;
}
