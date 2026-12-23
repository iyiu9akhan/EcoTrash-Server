import { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import { requireAuth, type AuthDependencies } from '../middleware/auth.js';
import { createRateLimit } from '../middleware/rate-limit.js';
import { CollectionRequestModel } from '../models/collection-request.js';
import type { CollectionRequestDocument } from '../models/collection-request.js';
import { UploadIntentModel } from '../models/upload-intent.js';
import type { UploadIntentDocument } from '../models/upload-intent.js';
import { UserProfileModel } from '../models/user-profile.js';
import type { UserProfileDocument } from '../models/user-profile.js';
import { WasteCategoryModel } from '../models/waste-category.js';
import {
  createSignedUpload,
  getUploadPolicy,
  isCloudinarySecureUrl,
  validateCloudinaryAsset,
  type CloudinaryAssetMetadata,
  type UploadIntegration,
} from '../services/cloudinary.js';
import { UPLOAD_PURPOSES, type UploadPurpose } from '../types/enums.js';
import { objectIdSchema, toObjectId } from '../utils/validation.js';

export interface UploadRouterOptions {
  authDependencies: AuthDependencies;
  uploadIntegration?: UploadIntegration;
}

const signUploadSchema = z
  .object({
    purpose: z.enum(UPLOAD_PURPOSES),
    // Accepted for explicit clients; only image uploads are authorized.
    resourceType: z.literal('image').optional(),
    mimeType: z.string().trim().min(1).max(120),
    sizeBytes: z.number().int().positive(),
    targetId: objectIdSchema.optional(),
    itemIndex: z.number().int().min(0).optional(),
  })
  .strict();

const completeUploadSchema = z
  .object({
    publicId: z.string().trim().min(1).max(512).optional(),
    assetId: z.string().trim().min(1).max(191).optional(),
    secureUrl: z.string().trim().min(1).max(2048).optional(),
  })
  .strict()
  .refine((value) => value.publicId !== undefined || value.assetId !== undefined, {
    message: 'publicId or assetId is required',
  });

interface AuthorizedTarget {
  targetId?: Types.ObjectId;
  itemIndex?: number;
}

function requireUploadIntegration(
  integration: UploadIntegration | undefined,
): UploadIntegration {
  if (!integration) {
    throw new AppError('Image uploads are not configured', {
      statusCode: 503,
      code: 'UPLOAD_NOT_CONFIGURED',
    });
  }
  return integration;
}

function isOperatorAssignedToRequest(
  user: UserProfileDocument,
  request: CollectionRequestDocument,
): boolean {
  // Strict ownership: the request must be assigned to this operator. Being in
  // the same service area or recycling center is not enough.
  return request.operatorId !== undefined && String(request.operatorId) === String(user._id);
}

async function loadRequest(requestId: string): Promise<CollectionRequestDocument> {
  const request = await CollectionRequestModel.findById(requestId);
  if (!request) {
    throw new AppError('Collection request not found', {
      statusCode: 404,
      code: 'COLLECTION_REQUEST_NOT_FOUND',
    });
  }
  return request;
}

async function authorizeUpload(
  user: UserProfileDocument,
  purpose: UploadPurpose,
  input: { targetId?: string; itemIndex?: number },
): Promise<AuthorizedTarget> {
  const policy = getUploadPolicy(purpose);

  if (!policy.roles.includes(user.role)) {
    throw new AppError('You cannot upload an image for this use case', {
      statusCode: 403,
      code: 'FORBIDDEN',
      details: { allowedRoles: policy.roles },
    });
  }

  switch (purpose) {
    case 'WASTE_CATEGORY_IMAGE': {
      if (input.itemIndex !== undefined) {
        throw new AppError('itemIndex is not valid for this upload use case', {
          statusCode: 400,
          code: 'VALIDATION_ERROR',
        });
      }
      if (input.targetId !== undefined) {
        if (!(await WasteCategoryModel.exists({ _id: input.targetId }))) {
          throw new AppError('Waste category not found', {
            statusCode: 404,
            code: 'CATEGORY_NOT_FOUND',
          });
        }
        return { targetId: toObjectId(input.targetId) };
      }
      return {};
    }

    case 'CUSTOMER_PROFILE_IMAGE': {
      if (input.itemIndex !== undefined) {
        throw new AppError('itemIndex is not valid for this upload use case', {
          statusCode: 400,
          code: 'VALIDATION_ERROR',
        });
      }
      if (input.targetId !== undefined && input.targetId !== String(user._id)) {
        throw new AppError('You can only change your own profile image', {
          statusCode: 403,
          code: 'FORBIDDEN',
        });
      }
      return { targetId: user._id };
    }

    case 'OPERATOR_PROFILE_IMAGE': {
      if (input.itemIndex !== undefined) {
        throw new AppError('itemIndex is not valid for this upload use case', {
          statusCode: 400,
          code: 'VALIDATION_ERROR',
        });
      }

      if (user.role === 'ADMIN') {
        if (input.targetId === undefined || input.targetId === String(user._id)) {
          return { targetId: user._id };
        }
        const operator = await UserProfileModel.findOne({
          _id: input.targetId,
          role: 'OPERATOR',
        }).select('_id');
        if (!operator) {
          throw new AppError('Operator not found', {
            statusCode: 404,
            code: 'OPERATOR_NOT_FOUND',
          });
        }
        return { targetId: operator._id };
      }

      if (input.targetId !== undefined && input.targetId !== String(user._id)) {
        throw new AppError('You can only change your own profile image', {
          statusCode: 403,
          code: 'FORBIDDEN',
        });
      }
      return { targetId: user._id };
    }

    case 'WASTE_ITEM_IMAGE': {
      if (input.targetId === undefined) {
        if (input.itemIndex !== undefined) {
          throw new AppError('itemIndex requires a target collection request', {
            statusCode: 400,
            code: 'VALIDATION_ERROR',
          });
        }
        return {};
      }

      if (input.itemIndex === undefined) {
        throw new AppError('itemIndex is required when targeting a collection request', {
          statusCode: 400,
          code: 'VALIDATION_ERROR',
        });
      }

      const request = await loadRequest(input.targetId);
      const isOwner = String(request.customerId) === String(user._id);
      const canManage = user.role === 'ADMIN' || isOperatorAssignedToRequest(user, request);

      if (!isOwner && !canManage) {
        throw new AppError('You cannot add an image to this collection request', {
          statusCode: 403,
          code: 'FORBIDDEN',
        });
      }

      if (input.itemIndex >= request.items.length) {
        throw new AppError('Collection request item not found', {
          statusCode: 404,
          code: 'COLLECTION_ITEM_NOT_FOUND',
        });
      }

      return { targetId: request._id, itemIndex: input.itemIndex };
    }

    case 'COLLECTION_PROOF_IMAGE': {
      if (input.itemIndex !== undefined) {
        throw new AppError('itemIndex is not valid for this upload use case', {
          statusCode: 400,
          code: 'VALIDATION_ERROR',
        });
      }
      if (input.targetId === undefined) {
        throw new AppError('A collection request is required for proof images', {
          statusCode: 400,
          code: 'VALIDATION_ERROR',
        });
      }

      const request = await loadRequest(input.targetId);
      // Strict ownership: a proof image belongs to the operator the request
      // is assigned to, not merely to an operator of the same area.
      const isAssignedOperator =
        request.operatorId !== undefined &&
        String(request.operatorId) === String(user._id);
      if (user.role !== 'ADMIN' && !isAssignedOperator) {
        throw new AppError('You are not assigned to this collection request', {
          statusCode: 403,
          code: 'FORBIDDEN',
        });
      }

      return { targetId: request._id };
    }
  }
}

interface AttachResult {
  type: string;
  id: string;
  itemIndex?: number;
}

async function attachValidatedAsset(
  intent: UploadIntentDocument,
): Promise<AttachResult | null> {
  const secureUrl = intent.secureUrl;
  const publicId = intent.publicId;

  if (!secureUrl) {
    throw new AppError('Upload metadata is incomplete', {
      statusCode: 500,
      code: 'UPLOAD_STATE_INVALID',
    });
  }

  switch (intent.purpose) {
    case 'WASTE_CATEGORY_IMAGE': {
      if (!intent.targetId) {
        return null;
      }
      const category = await WasteCategoryModel.findByIdAndUpdate(
        intent.targetId,
        { $set: { image: secureUrl, imagePublicId: publicId } },
        { returnDocument: 'after', runValidators: true },
      );
      if (!category) {
        throw new AppError('Waste category not found', {
          statusCode: 404,
          code: 'CATEGORY_NOT_FOUND',
        });
      }
      return { type: 'WASTE_CATEGORY', id: String(category._id) };
    }

    case 'CUSTOMER_PROFILE_IMAGE':
    case 'OPERATOR_PROFILE_IMAGE': {
      const targetId = intent.targetId ?? intent.ownerId;
      const profile = await UserProfileModel.findByIdAndUpdate(
        targetId,
        { $set: { profileImage: secureUrl, profileImagePublicId: publicId } },
        { returnDocument: 'after', runValidators: true },
      );
      if (!profile) {
        throw new AppError('User profile not found', {
          statusCode: 404,
          code: 'USER_NOT_FOUND',
        });
      }
      return { type: 'USER_PROFILE', id: String(profile._id) };
    }

    case 'WASTE_ITEM_IMAGE': {
      if (!intent.targetId || intent.itemIndex === undefined) {
        return null;
      }

      const itemIndex = intent.itemIndex;
      // wasteImage is an immutable snapshot field. The only permitted change is
      // filling it once when it is still empty, performed natively so Mongoose
      // cannot strip the immutable path. The filter makes it a one-time claim.
      const result = await CollectionRequestModel.collection.updateOne(
        {
          _id: intent.targetId,
          [`items.${itemIndex}.wasteImage`]: { $exists: false },
        },
        {
          $set: {
            [`items.${itemIndex}.wasteImage`]: secureUrl,
            [`items.${itemIndex}.wasteImagePublicId`]: publicId,
          },
        },
      );

      if (result.matchedCount === 0) {
        throw new AppError('The collection item already has a waste image', {
          statusCode: 409,
          code: 'IMAGE_ALREADY_SET',
        });
      }

      return {
        type: 'COLLECTION_ITEM',
        id: String(intent.targetId),
        itemIndex,
      };
    }

    case 'COLLECTION_PROOF_IMAGE': {
      if (!intent.targetId) {
        return null;
      }
      const request = await CollectionRequestModel.findByIdAndUpdate(
        intent.targetId,
        { $set: { proofImage: secureUrl, proofImagePublicId: publicId } },
        { returnDocument: 'after', runValidators: true },
      );
      if (!request) {
        throw new AppError('Collection request not found', {
          statusCode: 404,
          code: 'COLLECTION_REQUEST_NOT_FOUND',
        });
      }
      return { type: 'COLLECTION_REQUEST', id: String(request._id) };
    }
  }
}

export function createUploadRouter({
  authDependencies,
  uploadIntegration,
}: UploadRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(authDependencies);
  // Signing and completing uploads both touch Cloudinary (completion fetches
  // asset metadata), so bound them per user.
  const uploadLimit = createRateLimit({
    windowMs: 60_000,
    max: 20,
    scope: 'upload',
    code: 'UPLOAD_RATE_LIMITED',
    message: 'Too many image uploads. Please wait a moment and try again.',
  });

  router.post('/signature', authenticate, uploadLimit, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const integration = requireUploadIntegration(uploadIntegration);
    const input = signUploadSchema.parse(req.body);
    const target = await authorizeUpload(user, input.purpose, {
      ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
      ...(input.itemIndex !== undefined ? { itemIndex: input.itemIndex } : {}),
    });

    const now = integration.now?.() ?? new Date();
    const signed = createSignedUpload({
      config: integration.config,
      purpose: input.purpose,
      ownerProfileId: String(user._id),
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      now,
    });

    const intent = await UploadIntentModel.create({
      ownerId: user._id,
      purpose: input.purpose,
      folder: signed.folder,
      assetId: signed.assetId,
      publicId: signed.publicId,
      mimeType: input.mimeType.toLowerCase(),
      maxBytes: signed.maxFileSize,
      expiresAt: signed.expiresAt,
      ...(target.targetId !== undefined ? { targetId: target.targetId } : {}),
      ...(target.itemIndex !== undefined ? { itemIndex: target.itemIndex } : {}),
    });

    res.status(200).json({
      upload: {
        intentId: String(intent._id),
        purpose: input.purpose,
        ...signed,
      },
    });
  });

  router.post('/complete', authenticate, uploadLimit, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const integration = requireUploadIntegration(uploadIntegration);
    const input = completeUploadSchema.parse(req.body);
    const now = integration.now?.() ?? new Date();

    const query: Record<string, unknown> = { ownerId: user._id };
    if (input.publicId !== undefined) {
      query['publicId'] = input.publicId;
    } else {
      query['assetId'] = input.assetId;
    }

    const intent = await UploadIntentModel.findOne(query);
    if (!intent) {
      throw new AppError('Upload authorization not found', {
        statusCode: 404,
        code: 'UPLOAD_INTENT_NOT_FOUND',
      });
    }

    if (intent.status === 'COMPLETED') {
      throw new AppError('This upload was already completed', {
        statusCode: 409,
        code: 'UPLOAD_ALREADY_COMPLETED',
      });
    }

    if (intent.expiresAt.getTime() <= now.getTime()) {
      throw new AppError('This upload authorization has expired', {
        statusCode: 410,
        code: 'UPLOAD_INTENT_EXPIRED',
      });
    }

    // Re-check ownership/assignment now: the target may have changed hands or
    // been deleted since the signature was issued.
    await authorizeUpload(user, intent.purpose, {
      ...(intent.targetId !== undefined ? { targetId: String(intent.targetId) } : {}),
      ...(intent.itemIndex !== undefined ? { itemIndex: intent.itemIndex } : {}),
    });

    if (
      input.secureUrl !== undefined &&
      !isCloudinarySecureUrl(input.secureUrl, integration.config.cloudName)
    ) {
      throw new AppError('Only trusted Cloudinary URLs are accepted', {
        statusCode: 400,
        code: 'UNTRUSTED_IMAGE_URL',
      });
    }

    const metadata = await integration.adminClient.getImage(intent.publicId);
    if (!metadata) {
      throw new AppError('The uploaded asset could not be found', {
        statusCode: 400,
        code: 'UPLOAD_ASSET_NOT_FOUND',
      });
    }

    let validated: CloudinaryAssetMetadata;
    try {
      validated = validateCloudinaryAsset({
        metadata,
        expectedPublicId: intent.publicId,
        policy: getUploadPolicy(intent.purpose),
        cloudName: integration.config.cloudName,
      });

      if (input.secureUrl !== undefined && input.secureUrl !== validated.secureUrl) {
        throw new AppError('The supplied URL does not match the uploaded asset', {
          statusCode: 400,
          code: 'UNTRUSTED_IMAGE_URL',
        });
      }
    } catch (error) {
      // The bytes are already stored in Cloudinary. Remove the rejected asset
      // (best effort) so an oversized or invalid upload cannot be used to fill
      // the account's storage; the DB intent stays PENDING and expires.
      await integration.adminClient.deleteImage?.(intent.publicId).catch(() => undefined);
      throw error;
    }

    // Claim the intent atomically: a signature can be completed exactly once,
    // which prevents replaying it to overwrite a later asset.
    const claimed = await UploadIntentModel.findOneAndUpdate(
      { _id: intent._id, ownerId: user._id, status: 'PENDING', expiresAt: { $gt: now } },
      {
        $set: {
          status: 'COMPLETED',
          secureUrl: validated.secureUrl,
          format: validated.format,
          bytes: validated.bytes,
          completedAt: now,
        },
      },
      { returnDocument: 'after' },
    );

    if (!claimed) {
      throw new AppError('This upload authorization is no longer valid', {
        statusCode: 409,
        code: 'UPLOAD_ALREADY_COMPLETED',
      });
    }

    let attachedTo: AttachResult | null;
    try {
      attachedTo = await attachValidatedAsset(claimed);
    } catch (error) {
      // The asset is still unclaimed by a resource, so release the intent for a
      // retry instead of leaving it COMPLETED without an attachment.
      await UploadIntentModel.updateOne(
        { _id: claimed._id, status: 'COMPLETED' },
        {
          $set: { status: 'PENDING' },
          $unset: { secureUrl: 1, format: 1, bytes: 1, completedAt: 1 },
        },
      );
      throw error;
    }

    res.status(200).json({
      asset: {
        publicId: claimed.publicId,
        secureUrl: claimed.secureUrl,
        format: claimed.format,
        bytes: claimed.bytes,
        purpose: claimed.purpose,
        attachedTo,
      },
    });
  });

  return router;
}
