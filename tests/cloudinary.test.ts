import { describe, expect, it, vi } from 'vitest';
import {
  assertUploadRequest,
  buildUploadFolder,
  createCloudinaryAdminClient,
  createSignedUpload,
  isCloudinarySecureUrl,
  signCloudinaryParams,
  UPLOAD_POLICIES,
  validateCloudinaryAsset,
  type CloudinaryConfig,
  type CloudinaryAssetMetadata,
} from '../src/services/cloudinary.js';
import { UPLOAD_PURPOSES } from '../src/types/enums.js';

const config: CloudinaryConfig = {
  cloudName: 'ecotrash-demo',
  apiKey: 'api-key',
  apiSecret: 'api-secret',
  folderRoot: 'ecotrash',
  uploadTtlSeconds: 300,
};

const ownerId = '64b7f0c2a1b2c3d4e5f6a7b8';

describe('upload policies', () => {
  it('defines exactly the five required image use cases', () => {
    expect(Object.keys(UPLOAD_POLICIES).sort()).toEqual([...UPLOAD_PURPOSES].sort());
  });

  it('rejects unsupported MIME types', () => {
    expect(() => assertUploadRequest('WASTE_CATEGORY_IMAGE', 'image/gif', 100)).toThrow(
      /Unsupported image type/,
    );
    expect(() => assertUploadRequest('CUSTOMER_PROFILE_IMAGE', 'application/pdf', 100)).toThrow(
      /Unsupported image type/,
    );
  });

  it('rejects oversized files per use case', () => {
    expect(() => assertUploadRequest('CUSTOMER_PROFILE_IMAGE', 'image/png', 3 * 1024 * 1024)).toThrow(
      /too large/,
    );
    expect(() => assertUploadRequest('WASTE_CATEGORY_IMAGE', 'image/png', 1024)).not.toThrow();
  });

  it('scopes folders by purpose and owner', () => {
    expect(buildUploadFolder('CUSTOMER_PROFILE_IMAGE', ownerId)).toBe(
      `ecotrash/customer-profiles/${ownerId}`,
    );
    expect(buildUploadFolder('WASTE_CATEGORY_IMAGE', ownerId, 'tenant')).toBe(
      `tenant/waste-categories/${ownerId}`,
    );
  });
});

describe('Cloudinary signature', () => {
  it('is deterministic, order independent and excludes undefined params', () => {
    const first = signCloudinaryParams(
      { timestamp: 123, folder: 'a/b', public_id: 'x', ignored: undefined },
      'secret',
    );
    const second = signCloudinaryParams(
      { public_id: 'x', folder: 'a/b', timestamp: 123 },
      'secret',
    );

    expect(first).toBe(second);
    expect(first).toMatch(/^[a-f0-9]{40}$/);
  });

  it('changes when the secret or a signed value changes', () => {
    const base = signCloudinaryParams({ timestamp: 123, public_id: 'x' }, 'secret');

    expect(signCloudinaryParams({ timestamp: 124, public_id: 'x' }, 'secret')).not.toBe(base);
    expect(signCloudinaryParams({ timestamp: 123, public_id: 'x' }, 'other')).not.toBe(base);
  });

  it('creates a short-lived, owner-scoped upload without leaking the secret', () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const signed = createSignedUpload({
      config,
      purpose: 'WASTE_ITEM_IMAGE',
      ownerProfileId: ownerId,
      mimeType: 'image/webp',
      sizeBytes: 1024,
      now,
      assetId: 'asset-1',
    });

    expect(signed.folder).toBe(`ecotrash/waste-items/${ownerId}`);
    expect(signed.publicId).toBe(`ecotrash/waste-items/${ownerId}/asset-1`);
    expect(signed.uploadParams['public_id']).toBe('asset-1');
    expect(signed.uploadParams['folder']).toBe(signed.folder);
    expect(signed.uploadParams['allowed_formats']).toBe('jpg,png,webp');
    // Unsupported fields such as max_file_size must never be signed or sent:
    // Cloudinary would reject the signature. The size limit is enforced by the
    // client check and the server-side asset validation instead.
    expect(signed.uploadParams).not.toHaveProperty('max_file_size');
    expect(signed.maxFileSize).toBe(5 * 1024 * 1024);
    expect(signed.signature).toBe(
      signCloudinaryParams(signed.uploadParams, config.apiSecret),
    );
    expect(signed.expiresAt.toISOString()).toBe('2026-01-01T00:05:00.000Z');
    expect(JSON.stringify(signed)).not.toContain('api-secret');
  });
});

describe('strict Cloudinary URL validation', () => {
  it('accepts only HTTPS delivery URLs for the configured cloud', () => {
    expect(
      isCloudinarySecureUrl(
        'https://res.cloudinary.com/ecotrash-demo/image/upload/v1/ecotrash/waste-items/u/a.png',
        'ecotrash-demo',
      ),
    ).toBe(true);

    expect(
      isCloudinarySecureUrl(
        'http://res.cloudinary.com/ecotrash-demo/image/upload/a.png',
        'ecotrash-demo',
      ),
    ).toBe(false);
    expect(
      isCloudinarySecureUrl('https://evil.example/ecotrash-demo/image/upload/a.png', 'ecotrash-demo'),
    ).toBe(false);
    expect(
      isCloudinarySecureUrl('https://res.cloudinary.com/other/image/upload/a.png', 'ecotrash-demo'),
    ).toBe(false);
    expect(
      isCloudinarySecureUrl(
        'https://user:pass@res.cloudinary.com/ecotrash-demo/image/upload/a.png',
        'ecotrash-demo',
      ),
    ).toBe(false);
    expect(
      isCloudinarySecureUrl(
        'https://res.cloudinary.com:8443/ecotrash-demo/image/upload/a.png',
        'ecotrash-demo',
      ),
    ).toBe(false);
    expect(
      isCloudinarySecureUrl(
        'https://res.cloudinary.com/ecotrash-demo/image/upload/%2e%2e/secret.png',
        'ecotrash-demo',
      ),
    ).toBe(false);
  });
});

describe('stored asset validation', () => {
  const metadata: CloudinaryAssetMetadata = {
    publicId: `ecotrash/collection-proofs/${ownerId}/asset-1`,
    secureUrl: `https://res.cloudinary.com/ecotrash-demo/image/upload/v1/ecotrash/collection-proofs/${ownerId}/asset-1.png`,
    format: 'png',
    bytes: 2048,
    resourceType: 'image',
    type: 'upload',
  };
  const policy = UPLOAD_POLICIES['COLLECTION_PROOF_IMAGE'];

  it('accepts a matching stored image', () => {
    expect(
      validateCloudinaryAsset({
        metadata,
        expectedPublicId: metadata.publicId,
        policy,
        cloudName: config.cloudName,
      }),
    ).toBe(metadata);
  });

  it('rejects a different public id', () => {
    expect(() =>
      validateCloudinaryAsset({
        metadata,
        expectedPublicId: 'ecotrash/collection-proofs/someone-else/asset-1',
        policy,
        cloudName: config.cloudName,
      }),
    ).toThrow(/public id/);
  });

  it('rejects a disallowed format', () => {
    expect(() =>
      validateCloudinaryAsset({
        metadata: { ...metadata, format: 'gif' },
        expectedPublicId: metadata.publicId,
        policy,
        cloudName: config.cloudName,
      }),
    ).toThrow(/format/);
  });

  it('rejects files above the use-case limit', () => {
    expect(() =>
      validateCloudinaryAsset({
        metadata: { ...metadata, bytes: policy.maxBytes + 1 },
        expectedPublicId: metadata.publicId,
        policy,
        cloudName: config.cloudName,
      }),
    ).toThrow(/size limit/);
  });

  it('rejects untrusted delivery hosts', () => {
    expect(() =>
      validateCloudinaryAsset({
        metadata: { ...metadata, secureUrl: 'https://evil.example/a.png' },
        expectedPublicId: metadata.publicId,
        policy,
        cloudName: config.cloudName,
      }),
    ).toThrow(/trusted Cloudinary URL/);
  });
});

describe('Cloudinary admin client', () => {
  it('looks up the asset with Basic auth and maps the response', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          resources: [
            {
              public_id: 'ecotrash/waste-items/u/a',
              secure_url: 'https://res.cloudinary.com/ecotrash-demo/image/upload/v1/ecotrash/waste-items/u/a.png',
              format: 'png',
              bytes: 10,
              resource_type: 'image',
              type: 'upload',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const client = createCloudinaryAdminClient(config, fetchMock as typeof fetch);
    const result = await client.getImage('ecotrash/waste-items/u/a');

    expect(result).toMatchObject({
      publicId: 'ecotrash/waste-items/u/a',
      format: 'png',
      bytes: 10,
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('public_ids%5B%5D=ecotrash%2Fwaste-items%2Fu%2Fa');
    expect((init.headers as Record<string, string>)['Authorization']).toMatch(/^Basic /);
  });

  it('returns null when Cloudinary does not know the asset', async () => {
    const client = createCloudinaryAdminClient(
      config,
      (async () => new Response(JSON.stringify({ resources: [] }), { status: 200 })) as typeof fetch,
    );

    await expect(client.getImage('missing')).resolves.toBeNull();
  });

  it('fails closed when Cloudinary responds with an error', async () => {
    const client = createCloudinaryAdminClient(
      config,
      (async () => new Response('nope', { status: 500 })) as typeof fetch,
    );

    await expect(client.getImage('x')).rejects.toThrow(/could not verify/);
  });
});
