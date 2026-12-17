import { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import type { Auth } from '../auth/better-auth.js';
import { AppError } from '../errors/app-error.js';
import { requireAuth, requireRole, type AuthDependencies } from '../middleware/auth.js';
import { UserProfileModel, type UserProfileDocument } from '../models/user-profile.js';
import type { Role } from '../types/enums.js';

const objectIdSchema = z
  .string()
  .trim()
  .regex(/^[a-f\d]{24}$/i, 'must be a 24-character ObjectId');

const createOperatorSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'must be a valid email address'),
  password: z.string().min(8, 'password must be at least 8 characters').max(128),
  phone: z
    .string()
    .trim()
    .regex(/^\+?[1-9]\d{1,14}$/, 'must be a valid international phone number')
    .optional(),
  serviceAreaId: objectIdSchema.optional(),
  recyclingCenterId: objectIdSchema.optional(),
});

export interface PublicUser {
  id: string;
  authUserId: string;
  role: Role;
  phone: string | null;
  serviceAreaId: string | null;
  recyclingCenterId: string | null;
  isActive: boolean;
}

export function toPublicUser(user: UserProfileDocument): PublicUser {
  return {
    id: String(user._id),
    authUserId: user.authUserId,
    role: user.role,
    phone: user.phone ?? null,
    serviceAreaId: user.serviceAreaId ? String(user.serviceAreaId) : null,
    recyclingCenterId: user.recyclingCenterId ? String(user.recyclingCenterId) : null,
    isActive: user.isActive,
  };
}

export interface ApiRouterOptions {
  auth: Auth;
  authDependencies: AuthDependencies;
}

export function createApiRouter({ auth, authDependencies }: ApiRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(authDependencies);

  router.get('/me', authenticate, (req, res) => {
    if (!req.user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    res.status(200).json({ user: toPublicUser(req.user) });
  });

  // Only an ADMIN can create an OPERATOR. The public Better Auth sign-up
  // endpoint always creates CUSTOMER profiles via the database hook.
  router.post('/admin/operators', authenticate, requireRole('ADMIN'), async (req, res) => {
    const input = createOperatorSchema.parse(req.body);

    const created = await auth.api.signUpEmail({
      body: {
        name: input.name,
        email: input.email,
        password: input.password,
      },
    });

    const assignments: Record<string, unknown> = { role: 'OPERATOR' };
    if (input.phone) {
      assignments['phone'] = input.phone;
    }
    if (input.serviceAreaId) {
      assignments['serviceAreaId'] = new Types.ObjectId(input.serviceAreaId);
    }
    if (input.recyclingCenterId) {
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

    res.status(201).json({ user: toPublicUser(profile) });
  });

  return router;
}
