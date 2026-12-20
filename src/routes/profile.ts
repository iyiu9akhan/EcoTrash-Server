import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import { requireAuth, type AuthDependencies } from '../middleware/auth.js';
import { UserProfileModel } from '../models/user-profile.js';
import type { UploadIntegration } from '../services/cloudinary.js';
import { resolveCompletedUpload } from '../services/upload-intents.js';
import type { UploadPurpose } from '../types/enums.js';
import { toPublicUser } from '../utils/users.js';

export interface ProfileRouterOptions {
  authDependencies: AuthDependencies;
  uploadIntegration?: UploadIntegration;
}

const phoneSchema = z
  .string()
  .trim()
  .regex(/^\+?[1-9]\d{1,14}$/, 'must be a valid international phone number');

const updateProfileSchema = z
  .object({
    phone: phoneSchema.nullable().optional(),
    profileImage: z.string().trim().min(1).max(2048).nullable().optional(),
    profileImagePublicId: z.string().trim().min(1).max(512).nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field is required',
  });

function profileImagePurposes(role: string): readonly UploadPurpose[] {
  if (role === 'CUSTOMER') {
    return ['CUSTOMER_PROFILE_IMAGE'];
  }
  // Operators own OPERATOR_PROFILE_IMAGE uploads. Admins administer operators
  // and use the same purpose for their own profile picture.
  return ['OPERATOR_PROFILE_IMAGE'];
}

export function createProfileRouter({
  authDependencies,
  uploadIntegration,
}: ProfileRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(authDependencies);

  router.get('/', authenticate, (req, res) => {
    if (!req.user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    res.status(200).json({ user: toPublicUser(req.user) });
  });

  router.patch('/', authenticate, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const input = updateProfileSchema.parse(req.body);
    const update: Record<string, unknown> = {};
    const unset: Record<string, 1> = {};

    if (input.phone !== undefined) {
      if (input.phone === null) {
        unset['phone'] = 1;
      } else {
        update['phone'] = input.phone;
      }
    }

    const imageCleared = input.profileImage === null || input.profileImagePublicId === null;
    const imageProvided =
      (input.profileImage !== undefined && input.profileImage !== null) ||
      (input.profileImagePublicId !== undefined && input.profileImagePublicId !== null);

    if (imageCleared && imageProvided) {
      throw new AppError('Cannot clear and set the profile image in the same request', {
        statusCode: 400,
        code: 'VALIDATION_ERROR',
      });
    }

    if (imageCleared) {
      unset['profileImage'] = 1;
      unset['profileImagePublicId'] = 1;
    } else if (imageProvided) {
      const resolved = await resolveCompletedUpload({
        ownerId: String(user._id),
        purposes: profileImagePurposes(user.role),
        ...(typeof input.profileImagePublicId === 'string'
          ? { publicId: input.profileImagePublicId }
          : {}),
        ...(typeof input.profileImage === 'string' ? { url: input.profileImage } : {}),
        ...(uploadIntegration ? { uploadIntegration } : {}),
      });

      update['profileImage'] = resolved.secureUrl;
      update['profileImagePublicId'] = resolved.publicId;
    }

    const updated = await UserProfileModel.findByIdAndUpdate(
      user._id,
      {
        $set: update,
        ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
      },
      { returnDocument: 'after', runValidators: true },
    );

    if (!updated) {
      throw new AppError('User profile not found', {
        statusCode: 404,
        code: 'USER_NOT_FOUND',
      });
    }

    res.status(200).json({ user: toPublicUser(updated) });
  });

  return router;
}
