import { Types } from 'mongoose';
import { AppError } from '../errors/app-error.js';
import { UploadIntentModel } from '../models/upload-intent.js';
import type { UploadPurpose } from '../types/enums.js';
import { isCloudinarySecureUrl, type UploadIntegration } from './cloudinary.js';

export interface ResolveUploadReferenceOptions {
  ownerId: string;
  purposes: readonly UploadPurpose[];
  publicId?: string;
  url?: string;
  uploadIntegration?: UploadIntegration;
}

export interface ResolvedUpload {
  publicId: string;
  secureUrl: string;
}

/**
 * Resolves a client-supplied image reference to a *completed* upload intent
 * owned by the caller. This is the only way a remote image URL can enter a
 * resource: arbitrary URLs are never stored.
 */
export async function resolveCompletedUpload({
  ownerId,
  purposes,
  publicId,
  url,
  uploadIntegration,
}: ResolveUploadReferenceOptions): Promise<ResolvedUpload> {
  if (!uploadIntegration) {
    if (publicId !== undefined) {
      throw new AppError('Image uploads are not configured', {
        statusCode: 503,
        code: 'UPLOAD_NOT_CONFIGURED',
      });
    }
    throw new AppError('Remote image URLs must come from a validated upload', {
      statusCode: 400,
      code: 'UNTRUSTED_IMAGE_URL',
    });
  }

  const query: Record<string, unknown> = {
    ownerId: new Types.ObjectId(ownerId),
    purpose: { $in: purposes },
    status: 'COMPLETED',
  };

  if (publicId !== undefined) {
    query['publicId'] = publicId;
  } else if (url !== undefined) {
    query['secureUrl'] = url;
  } else {
    throw new AppError('An image public id or URL is required', {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
  }

  const intent = await UploadIntentModel.findOne(query);

  if (
    !intent?.secureUrl ||
    !intent.format ||
    !isCloudinarySecureUrl(intent.secureUrl, uploadIntegration.config.cloudName)
  ) {
    throw new AppError('The image upload is missing, expired or not owned by you', {
      statusCode: 400,
      code: 'INVALID_IMAGE_UPLOAD',
    });
  }

  if (url !== undefined && publicId !== undefined && url !== intent.secureUrl) {
    throw new AppError('The image URL does not match the validated upload', {
      statusCode: 400,
      code: 'UNTRUSTED_IMAGE_URL',
    });
  }

  return { publicId: intent.publicId, secureUrl: intent.secureUrl };
}
