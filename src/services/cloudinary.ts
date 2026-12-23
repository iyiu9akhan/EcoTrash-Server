import { createHash, randomUUID } from 'node:crypto';
import { AppError } from '../errors/app-error.js';
import type { Role, UploadPurpose } from '../types/enums.js';

/**
 * Server-side upload policy for each of the five image use cases.
 * The client never chooses the folder, public id, format or size limit;
 * all of them are derived here and included in the signed payload.
 */
export interface UploadPolicy {
  purpose: UploadPurpose;
  folderSegment: string;
  roles: readonly Role[];
  mimeTypes: Readonly<Record<string, string>>;
  maxBytes: number;
}

const IMAGE_MIME_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
} as const;

export const UPLOAD_POLICIES: Readonly<Record<UploadPurpose, UploadPolicy>> = {
  WASTE_CATEGORY_IMAGE: {
    purpose: 'WASTE_CATEGORY_IMAGE',
    folderSegment: 'waste-categories',
    roles: ['ADMIN'],
    mimeTypes: IMAGE_MIME_TYPES,
    maxBytes: 5 * 1024 * 1024,
  },
  CUSTOMER_PROFILE_IMAGE: {
    purpose: 'CUSTOMER_PROFILE_IMAGE',
    folderSegment: 'customer-profiles',
    roles: ['CUSTOMER'],
    mimeTypes: IMAGE_MIME_TYPES,
    maxBytes: 2 * 1024 * 1024,
  },
  OPERATOR_PROFILE_IMAGE: {
    purpose: 'OPERATOR_PROFILE_IMAGE',
    folderSegment: 'operator-profiles',
    roles: ['OPERATOR', 'ADMIN'],
    mimeTypes: IMAGE_MIME_TYPES,
    maxBytes: 2 * 1024 * 1024,
  },
  WASTE_ITEM_IMAGE: {
    purpose: 'WASTE_ITEM_IMAGE',
    folderSegment: 'waste-items',
    roles: ['CUSTOMER', 'OPERATOR', 'ADMIN'],
    mimeTypes: IMAGE_MIME_TYPES,
    maxBytes: 5 * 1024 * 1024,
  },
  COLLECTION_PROOF_IMAGE: {
    purpose: 'COLLECTION_PROOF_IMAGE',
    folderSegment: 'collection-proofs',
    roles: ['OPERATOR', 'ADMIN'],
    mimeTypes: IMAGE_MIME_TYPES,
    maxBytes: 10 * 1024 * 1024,
  },
};

export interface CloudinaryConfig {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
  folderRoot: string;
  uploadTtlSeconds: number;
}

export function getUploadPolicy(purpose: UploadPurpose): UploadPolicy {
  return UPLOAD_POLICIES[purpose];
}

export function formatForMimeType(policy: UploadPolicy, mimeType: string): string | null {
  return policy.mimeTypes[mimeType.toLowerCase()] ?? null;
}

export function assertUploadRequest(
  purpose: UploadPurpose,
  mimeType: string,
  sizeBytes: number,
): { format: string; policy: UploadPolicy } {
  const policy = getUploadPolicy(purpose);
  const format = formatForMimeType(policy, mimeType);

  if (!format) {
    throw new AppError('Unsupported image type', {
      statusCode: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      details: { allowedMimeTypes: Object.keys(policy.mimeTypes) },
    });
  }

  if (!Number.isInteger(sizeBytes) || sizeBytes <= 0) {
    throw new AppError('sizeBytes must be a positive integer', {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
  }

  if (sizeBytes > policy.maxBytes) {
    throw new AppError('Image is too large', {
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
      details: { maxBytes: policy.maxBytes },
    });
  }

  return { format, policy };
}

/**
 * Every public id is scoped to the authenticated owner and use case:
 * `<root>/<purpose-folder>/<owner-profile-id>/<random-uuid>`.
 * A client can never request a folder or public id of its own choosing,
 * which prevents overwriting assets owned by somebody else.
 */
export function buildUploadFolder(
  purpose: UploadPurpose,
  ownerProfileId: string,
  folderRoot = 'ecotrash',
): string {
  const policy = getUploadPolicy(purpose);
  const root = folderRoot.replace(/^\/+|\/+$/g, '');
  return `${root}/${policy.folderSegment}/${ownerProfileId}`;
}

export type CloudinaryParamValue = string | number | boolean;

/**
 * Cloudinary's signature is SHA-1 over the alphabetically sorted
 * `key=value` pairs joined with `&`, followed by the API secret.
 * `file`, `api_key`, `cloud_name`, `resource_type` and `signature` are never
 * signed. Booleans are serialized as `true`/`false`.
 */
export function signCloudinaryParams(
  params: Readonly<Record<string, CloudinaryParamValue | undefined>>,
  apiSecret: string,
): string {
  const serialized = Object.keys(params)
    .filter((key) => params[key] !== undefined)
    .sort()
    .map((key) => `${key}=${String(params[key])}`)
    .join('&');

  return createHash('sha1').update(`${serialized}${apiSecret}`).digest('hex');
}

export interface SignedUpload {
  cloudName: string;
  apiKey: string;
  uploadUrl: string;
  timestamp: number;
  signature: string;
  folder: string;
  assetId: string;
  publicId: string;
  allowedFormats: string[];
  maxFileSize: number;
  expiresAt: Date;
  uploadParams: Record<string, string>;
}

export interface CreateSignedUploadOptions {
  config: CloudinaryConfig;
  purpose: UploadPurpose;
  ownerProfileId: string;
  mimeType: string;
  sizeBytes: number;
  now?: Date;
  assetId?: string;
}

export function createSignedUpload({
  config,
  purpose,
  ownerProfileId,
  mimeType,
  sizeBytes,
  now = new Date(),
  assetId = randomUUID(),
}: CreateSignedUploadOptions): SignedUpload {
  const { policy } = assertUploadRequest(purpose, mimeType, sizeBytes);
  const folder = buildUploadFolder(purpose, ownerProfileId, config.folderRoot);
  const timestamp = Math.floor(now.getTime() / 1000);
  const allowedFormats = Object.keys(policy.mimeTypes).map(
    (mime) => policy.mimeTypes[mime] as string,
  );
  const uniqueFormats = [...new Set(allowedFormats)];

  const signedParams: Record<string, CloudinaryParamValue> = {
    timestamp,
    folder,
    public_id: assetId,
    allowed_formats: uniqueFormats.join(','),
    overwrite: false,
  };

  return {
    cloudName: config.cloudName,
    apiKey: config.apiKey,
    uploadUrl: `https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudName)}/image/upload`,
    timestamp,
    signature: signCloudinaryParams(signedParams, config.apiSecret),
    folder,
    assetId,
    publicId: `${folder}/${assetId}`,
    allowedFormats: uniqueFormats,
    maxFileSize: policy.maxBytes,
    expiresAt: new Date(now.getTime() + config.uploadTtlSeconds * 1_000),
    // Derived from the exact signed object so the multipart fields can never
    // drift from what was hashed (the cause of "Invalid Signature" errors).
    uploadParams: Object.fromEntries(
      Object.entries(signedParams).map(([key, value]) => [key, String(value)]),
    ),
  };
}

/**
 * Strictly validates a Cloudinary delivery URL. Rejects http, other hosts,
 * credentials, ports, other cloud names and path traversal. Only the exact
 * `https://res.cloudinary.com/<cloud>/image/upload/` origin is trusted.
 */
export function isCloudinarySecureUrl(value: string, cloudName: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }

  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'res.cloudinary.com' ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    return false;
  }

  const prefix = `/${cloudName}/image/upload/`;
  if (!url.pathname.startsWith(prefix)) {
    return false;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }

  const remainder = decodedPath.slice(prefix.length);
  if (
    remainder.length === 0 ||
    remainder.includes('..') ||
    remainder.includes('//') ||
    remainder.includes('\\')
  ) {
    return false;
  }

  return true;
}

export interface CloudinaryAssetMetadata {
  publicId: string;
  secureUrl: string;
  format: string;
  bytes: number;
  resourceType: string;
  type: string;
}

export interface ValidateAssetOptions {
  metadata: CloudinaryAssetMetadata;
  expectedPublicId: string;
  policy: UploadPolicy;
  cloudName: string;
}

/**
 * Validates what Cloudinary actually stored. The client-supplied URL is never
 * trusted: callers persist `metadata.secureUrl` only after this check passes.
 */
export function validateCloudinaryAsset({
  metadata,
  expectedPublicId,
  policy,
  cloudName,
}: ValidateAssetOptions): CloudinaryAssetMetadata {
  const allowedFormats = new Set(Object.values(policy.mimeTypes));

  if (metadata.publicId !== expectedPublicId) {
    throw new AppError('Uploaded asset does not match the authorized public id', {
      statusCode: 400,
      code: 'UPLOAD_ASSET_MISMATCH',
    });
  }

  if (metadata.resourceType !== 'image' || metadata.type !== 'upload') {
    throw new AppError('Uploaded asset is not a stored image', {
      statusCode: 400,
      code: 'UPLOAD_ASSET_INVALID',
    });
  }

  if (!allowedFormats.has(metadata.format.toLowerCase())) {
    throw new AppError('Uploaded image format is not allowed for this use case', {
      statusCode: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      details: { allowedFormats: [...allowedFormats] },
    });
  }

  if (!Number.isInteger(metadata.bytes) || metadata.bytes <= 0 || metadata.bytes > policy.maxBytes) {
    throw new AppError('Uploaded image exceeds the size limit', {
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
      details: { maxBytes: policy.maxBytes },
    });
  }

  if (!isCloudinarySecureUrl(metadata.secureUrl, cloudName)) {
    throw new AppError('Uploaded asset URL is not a trusted Cloudinary URL', {
      statusCode: 400,
      code: 'UNTRUSTED_IMAGE_URL',
    });
  }

  const path = decodeURIComponent(new URL(metadata.secureUrl).pathname);
  if (!path.endsWith(`/${expectedPublicId}.${metadata.format}`)) {
    throw new AppError('Uploaded asset URL does not match its public id', {
      statusCode: 400,
      code: 'UPLOAD_ASSET_MISMATCH',
    });
  }

  return metadata;
}

interface CloudinaryAdminResource {
  public_id?: unknown;
  secure_url?: unknown;
  format?: unknown;
  bytes?: unknown;
  resource_type?: unknown;
  type?: unknown;
}

export interface CloudinaryAdminClient {
  /** Looks up the stored asset by public id. Returns null when it does not exist. */
  getImage(publicId: string): Promise<CloudinaryAssetMetadata | null>;
  /**
   * Removes an asset the server refused to attach (for example an oversized
   * file that was uploaded before its metadata could be validated), so a
   * rejected upload cannot be used to fill the account's storage.
   */
  deleteImage?(publicId: string): Promise<void>;
}

/** Everything the HTTP layer needs to run the signed upload flow. */
export interface UploadIntegration {
  config: CloudinaryConfig;
  adminClient: CloudinaryAdminClient;
  /** Injectable clock so expiry behaviour is testable. */
  now?: () => Date;
}

export type FetchLike = typeof fetch;

/**
 * Minimal Cloudinary Admin API client. It uses the API key/secret (never the
 * browser) to confirm that an upload really exists and to read its canonical
 * secure URL, format and byte size.
 */
export function createCloudinaryAdminClient(
  config: Pick<CloudinaryConfig, 'cloudName' | 'apiKey' | 'apiSecret'>,
  fetchImpl: FetchLike = fetch,
): CloudinaryAdminClient {
  const authorization = `Basic ${Buffer.from(
    `${config.apiKey}:${config.apiSecret}`,
    'utf8',
  ).toString('base64')}`;

  return {
    async getImage(publicId) {
      const params = new URLSearchParams();
      params.append('public_ids[]', publicId);
      params.append('max_results', '10');

      let response: Response;
      try {
        response = await fetchImpl(
          `https://api.cloudinary.com/v1_1/${encodeURIComponent(
            config.cloudName,
          )}/resources/image/upload?${params.toString()}`,
          { headers: { Authorization: authorization } },
        );
      } catch (error) {
        throw new AppError('Cloudinary could not verify the uploaded asset', {
          statusCode: 502,
          code: 'UPLOAD_VERIFICATION_FAILED',
          cause: error,
        });
      }

      if (!response.ok) {
        throw new AppError('Cloudinary could not verify the uploaded asset', {
          statusCode: 502,
          code: 'UPLOAD_VERIFICATION_FAILED',
          details: { status: response.status },
        });
      }

      let body: { resources?: CloudinaryAdminResource[] };
      try {
        body = (await response.json()) as { resources?: CloudinaryAdminResource[] };
      } catch {
        throw new AppError('Cloudinary returned malformed asset metadata', {
          statusCode: 502,
          code: 'UPLOAD_VERIFICATION_FAILED',
        });
      }
      const resource = body.resources?.find((entry) => entry.public_id === publicId);

      if (!resource) {
        return null;
      }

      if (
        typeof resource.public_id !== 'string' ||
        typeof resource.secure_url !== 'string' ||
        typeof resource.format !== 'string' ||
        typeof resource.bytes !== 'number' ||
        typeof resource.resource_type !== 'string' ||
        typeof resource.type !== 'string'
      ) {
        throw new AppError('Cloudinary returned malformed asset metadata', {
          statusCode: 502,
          code: 'UPLOAD_VERIFICATION_FAILED',
        });
      }

      return {
        publicId: resource.public_id,
        secureUrl: resource.secure_url,
        format: resource.format,
        bytes: resource.bytes,
        resourceType: resource.resource_type,
        type: resource.type,
      };
    },

    async deleteImage(publicId) {
      const params = new URLSearchParams();
      params.append('public_ids[]', publicId);

      let response: Response;
      try {
        response = await fetchImpl(
          `https://api.cloudinary.com/v1_1/${encodeURIComponent(
            config.cloudName,
          )}/resources/image/upload?${params.toString()}`,
          { method: 'DELETE', headers: { Authorization: authorization } },
        );
      } catch (error) {
        throw new AppError('Cloudinary could not remove the rejected asset', {
          statusCode: 502,
          code: 'UPLOAD_CLEANUP_FAILED',
          cause: error,
        });
      }

      if (!response.ok) {
        throw new AppError('Cloudinary could not remove the rejected asset', {
          statusCode: 502,
          code: 'UPLOAD_CLEANUP_FAILED',
          details: { status: response.status },
        });
      }
    },
  };
}
