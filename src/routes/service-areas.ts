import { Router } from "express";
import { Types } from "mongoose";
import { z } from "zod";
import { AppError } from "../errors/app-error.js";
import {
  requireAuth,
  requireRole,
  type AuthDependencies,
} from "../middleware/auth.js";
import { CollectionRequestModel } from "../models/collection-request.js";
import { RecyclingCenterModel } from "../models/recycling-center.js";
import { ServiceAreaModel } from "../models/service-area.js";
import type { ServiceArea } from "../models/service-area.js";
import { UserProfileModel } from "../models/user-profile.js";
import {
  booleanQuerySchema,
  buildSort,
  escapeRegExp,
  objectIdSchema,
  paginationMeta,
  parsePagination,
  sortOrderSchema,
} from "../utils/validation.js";

type ServiceAreaLike = ServiceArea & { _id: Types.ObjectId };

export interface ServiceAreaRouterOptions {
  authDependencies: AuthDependencies;
}

const codeSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .transform((value) => value.toUpperCase())
  .pipe(
    z
      .string()
      .regex(
        /^[A-Z0-9][A-Z0-9_-]*$/,
        'code may only contain letters, digits, "_" and "-"',
      ),
  );

const createServiceAreaSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    code: codeSchema,
    // City/district is required for new areas. The Mongoose field stays
    // optional so pre-existing areas without one keep loading.
    city: z.string().trim().min(1).max(120),
    description: z.string().trim().max(1000).optional(),
    isActive: z.boolean().default(true),
  })
  .strict();

const updateServiceAreaSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    code: codeSchema.optional(),
    // Optional on update, but a supplied value must be non-empty: city can
    // never be cleared back to blank.
    city: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(1000).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one field is required",
  });

const listQuerySchema = z.object({
  isActive: booleanQuerySchema.optional(),
  q: z.string().trim().max(120).optional(),
  sort: z.enum(["name", "code", "isActive", "createdAt", "updatedAt"]).optional(),
  order: sortOrderSchema,
});

export function toPublicServiceArea(area: ServiceAreaLike) {
  return {
    id: String(area._id),
    name: area.name,
    code: area.code,
    city: area.city ?? null,
    description: area.description ?? null,
    isActive: area.isActive,
    createdAt: area.createdAt,
    updatedAt: area.updatedAt,
  };
}

/** ADMIN mounts run requireRole first, so req.user is present only there. */
function isAdminRequest(req: { user?: { role: string } }): boolean {
  return req.user?.role === 'ADMIN';
}

export function createServiceAreaRouter({
  authDependencies,
}: ServiceAreaRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(authDependencies);
  const adminOnly = [authenticate, requireRole("ADMIN")] as const;

  router.get("/", async (req, res) => {
    const admin = isAdminRequest(req);
    const pagination = parsePagination(req.query);
    const filters = listQuerySchema.parse(req.query);
    // Anonymous callers only see active areas; the ADMIN alias keeps the
    // management view with inactive rows and the isActive filter.
    const query: Record<string, unknown> = admin ? {} : { isActive: true };

    if (admin && filters.isActive !== undefined) {
      query["isActive"] = filters.isActive;
    }
    if (filters.q !== undefined) {
      const pattern = new RegExp(escapeRegExp(filters.q), "i");
      query["$or"] = [{ name: pattern }, { code: pattern }, { city: pattern }];
    }

    const [areas, total] = await Promise.all([
      ServiceAreaModel.find(query)
        .sort(buildSort(filters.sort, filters.order, { isActive: -1, name: 1, _id: 1 }))
        .skip(pagination.skip)
        .limit(pagination.limit)
        .lean(),
      ServiceAreaModel.countDocuments(query),
    ]);

    res.status(200).json({
      serviceAreas: areas.map((area) =>
        toPublicServiceArea(area as ServiceAreaLike),
      ),
      pagination: paginationMeta(pagination, total),
    });
  });

  // "Active areas" are the selectable service regions for customers and
  // operators. Kept as a dedicated route so clients do not need a query flag.
  router.get("/active", async (_req, res) => {
    const areas = await ServiceAreaModel.find({ isActive: true })
      .sort({ name: 1, _id: 1 })
      .lean();

    res.status(200).json({
      serviceAreas: areas.map((area) =>
        toPublicServiceArea(area as ServiceAreaLike),
      ),
    });
  });

  router.get("/:areaId", async (req, res) => {
    const admin = isAdminRequest(req);
    const areaId = objectIdSchema.parse(req.params["areaId"]);
    const area = await ServiceAreaModel.findOne({
      _id: areaId,
      ...(admin ? {} : { isActive: true }),
    }).lean();

    if (!area) {
      throw new AppError("Service area not found", {
        statusCode: 404,
        code: "SERVICE_AREA_NOT_FOUND",
      });
    }

    res
      .status(200)
      .json({ serviceArea: toPublicServiceArea(area as ServiceAreaLike) });
  });

  router.post("/", ...adminOnly, async (req, res) => {
    const input = createServiceAreaSchema.parse(req.body);
    const area = await ServiceAreaModel.create({
      name: input.name,
      code: input.code,
      isActive: input.isActive,
      city: input.city,
      ...(input.description !== undefined
        ? { description: input.description }
        : {}),
    });

    res
      .status(201)
      .json({ serviceArea: toPublicServiceArea(area as ServiceAreaLike) });
  });

  router.patch("/:areaId", ...adminOnly, async (req, res) => {
    const areaId = objectIdSchema.parse(req.params["areaId"]);
    const input = updateServiceAreaSchema.parse(req.body);

    const area = await ServiceAreaModel.findByIdAndUpdate(
      areaId,
      { $set: input },
      { new: true, runValidators: true },
    ).lean();

    if (!area) {
      throw new AppError("Service area not found", {
        statusCode: 404,
        code: "SERVICE_AREA_NOT_FOUND",
      });
    }

    res
      .status(200)
      .json({ serviceArea: toPublicServiceArea(area as ServiceAreaLike) });
  });

  router.delete("/:areaId", ...adminOnly, async (req, res) => {
    const areaId = objectIdSchema.parse(req.params["areaId"]);
    const id = new Types.ObjectId(areaId);

    const [centers, profiles, requests] = await Promise.all([
      RecyclingCenterModel.exists({ serviceAreaId: id }),
      UserProfileModel.exists({ serviceAreaId: id }),
      CollectionRequestModel.exists({ serviceAreaId: id }),
    ]);

    if (centers || profiles || requests) {
      throw new AppError(
        "Service area is still referenced; deactivate it instead of deleting it",
        { statusCode: 409, code: "SERVICE_AREA_IN_USE" },
      );
    }

    const area = await ServiceAreaModel.findByIdAndDelete(id);
    if (!area) {
      throw new AppError("Service area not found", {
        statusCode: 404,
        code: "SERVICE_AREA_NOT_FOUND",
      });
    }

    res.status(204).send();
  });

  return router;
}
