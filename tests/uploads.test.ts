import { Types } from 'mongoose';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { Auth } from '../src/auth/better-auth.js';
import { UploadIntentModel } from '../src/models/upload-intent.js';
import { UserProfileModel } from '../src/models/user-profile.js';
import { WasteCategoryModel } from '../src/models/waste-category.js';
import type {
  CloudinaryAdminClient,
  CloudinaryAssetMetadata,
  CloudinaryConfig,
} from '../src/services/cloudinary.js';
import { createLogger } from '../src/utils/logger.js';

const FRONTEND_ORIGIN = 'http://localhost:3000';

const config: CloudinaryConfig = {
  cloudName: 'test-cloud',
  apiKey: 'test-key',
  apiSecret: 'test-secret',
  folderRoot: 'ecotrash',
  uploadTtlSeconds: 300,
};

const admin = new UserProfileModel({
  _id: new Types.ObjectId(),
  authUserId: 'auth_admin',
  role: 'ADMIN',
  isActive: true,
});

const customer = new UserProfileModel({
  _id: new Types.ObjectId(),
  authUserId: 'auth_customer',
  role: 'CUSTOMER',
  isActive: true,
});

function createTestApp(options: {
  user: typeof admin;
  adminClient: CloudinaryAdminClient;
  now?: () => Date;
}) {
  vi.spyOn(UserProfileModel, 'findOne').mockReturnValue(options.user as never);

  return createApp({
    frontendOrigin: FRONTEND_ORIGIN,
    logger: createLogger('silent'),
    authIntegration: {
      auth: {} as Auth,
      verifyToken: async () => ({ sub: options.user.authUserId }),
    },
    uploadIntegration: {
      config,
      adminClient: options.adminClient,
      ...(options.now ? { now: options.now } : {}),
    },
  });
}

function createIntent(overrides: Partial<ConstructorParameters<typeof UploadIntentModel>[0]> = {}) {
  const assetId = 'asset-1';
  const folder = `ecotrash/waste-categories/${String(admin._id)}`;
  return new UploadIntentModel({
    _id: new Types.ObjectId(),
    ownerId: admin._id,
    purpose: 'WASTE_CATEGORY_IMAGE',
    status: 'PENDING',
    folder,
    assetId,
    publicId: `${folder}/${assetId}`,
    mimeType: 'image/png',
    maxBytes: 5 * 1024 * 1024,
    expiresAt: new Date(Date.now() + 60_000),
    ...overrides,
  });
}

function validMetadata(publicId: string): CloudinaryAssetMetadata {
  return {
    publicId,
    secureUrl: `https://res.cloudinary.com/${config.cloudName}/image/upload/v1/${publicId}.png`,
    format: 'png',
    bytes: 1024,
    resourceType: 'image',
    type: 'upload',
  };
}

describe('signed upload flow', () => {
  it('issues an owner-scoped signature for an authorized role', async () => {
    const createSpy = vi.spyOn(UploadIntentModel, 'create').mockImplementation((async (input) => {
      return new UploadIntentModel(input as Record<string, unknown>);
    }) as typeof UploadIntentModel.create);
    const app = createTestApp({
      user: admin,
      adminClient: { getImage: vi.fn() },
    });

    const response = await request(app)
      .post('/api/uploads/signature')
      .set('Authorization', 'Bearer token')
      .send({ purpose: 'WASTE_CATEGORY_IMAGE', mimeType: 'image/png', sizeBytes: 1024 });

    expect(response.status).toBe(200);
    const upload = response.body.upload as {
      publicId: string;
      folder: string;
      uploadParams: Record<string, string>;
      expiresAt: string;
    };
    expect(upload.publicId).toMatch(
      new RegExp(`^ecotrash/waste-categories/${String(admin._id)}/[a-f0-9-]+$`),
    );
    expect(upload.folder).toBe(`ecotrash/waste-categories/${String(admin._id)}`);
    expect(upload.uploadParams['public_id']).toBe(upload.publicId.split('/').pop());
    expect(JSON.stringify(response.body)).not.toContain(config.apiSecret);
    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  it('forbids a role that cannot use the requested use case', async () => {
    const createSpy = vi.spyOn(UploadIntentModel, 'create');
    const app = createTestApp({
      user: customer,
      adminClient: { getImage: vi.fn() },
    });

    const response = await request(app)
      .post('/api/uploads/signature')
      .set('Authorization', 'Bearer token')
      .send({ purpose: 'WASTE_CATEGORY_IMAGE', mimeType: 'image/png', sizeBytes: 1024 });

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('rejects unsupported MIME types and oversized files before creating an intent', async () => {
    const createSpy = vi.spyOn(UploadIntentModel, 'create');
    const app = createTestApp({
      user: admin,
      adminClient: { getImage: vi.fn() },
    });

    const wrongType = await request(app)
      .post('/api/uploads/signature')
      .set('Authorization', 'Bearer token')
      .send({ purpose: 'WASTE_CATEGORY_IMAGE', mimeType: 'image/gif', sizeBytes: 1024 });
    const tooLarge = await request(app)
      .post('/api/uploads/signature')
      .set('Authorization', 'Bearer token')
      .send({
        purpose: 'WASTE_CATEGORY_IMAGE',
        mimeType: 'image/png',
        sizeBytes: 6 * 1024 * 1024,
      });

    expect(wrongType.status).toBe(415);
    expect(tooLarge.status).toBe(413);
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('persists Cloudinary metadata only after validation', async () => {
    const categoryId = new Types.ObjectId();
    const intent = createIntent({ targetId: categoryId });
    const metadata = validMetadata(intent.publicId);

    vi.spyOn(UploadIntentModel, 'findOne').mockResolvedValue(intent);
    const claimSpy = vi.spyOn(UploadIntentModel, 'findOneAndUpdate').mockImplementation((async () => {
      intent.status = 'COMPLETED';
      intent.secureUrl = metadata.secureUrl;
      intent.format = metadata.format;
      intent.bytes = metadata.bytes;
      return intent;
    }) as typeof UploadIntentModel.findOneAndUpdate);
    vi.spyOn(WasteCategoryModel, 'exists').mockResolvedValue({ _id: categoryId } as never);
    const categorySpy = vi
      .spyOn(WasteCategoryModel, 'findByIdAndUpdate')
      .mockResolvedValue({ _id: categoryId } as never);

    const app = createTestApp({
      user: admin,
      adminClient: { getImage: vi.fn(async () => metadata) },
    });

    const response = await request(app)
      .post('/api/uploads/complete')
      .set('Authorization', 'Bearer token')
      .send({ publicId: intent.publicId });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      asset: {
        publicId: intent.publicId,
        secureUrl: metadata.secureUrl,
        format: 'png',
        bytes: 1024,
        attachedTo: { type: 'WASTE_CATEGORY', id: String(categoryId) },
      },
    });
    expect(claimSpy).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: admin._id, status: 'PENDING' }),
      expect.objectContaining({
        $set: expect.objectContaining({ secureUrl: metadata.secureUrl }),
      }),
      expect.anything(),
    );
    expect(categorySpy).toHaveBeenCalledWith(
      categoryId,
      { $set: { image: metadata.secureUrl, imagePublicId: intent.publicId } },
      expect.anything(),
    );
  });

  it('rejects arbitrary remote URLs before contacting Cloudinary', async () => {
    const intent = createIntent();
    const getImage = vi.fn();
    vi.spyOn(UploadIntentModel, 'findOne').mockResolvedValue(intent);

    const app = createTestApp({ user: admin, adminClient: { getImage } });

    const response = await request(app)
      .post('/api/uploads/complete')
      .set('Authorization', 'Bearer token')
      .send({ publicId: intent.publicId, secureUrl: 'https://evil.example/tracker.png' });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'UNTRUSTED_IMAGE_URL' } });
    expect(getImage).not.toHaveBeenCalled();
  });

  it('rejects metadata whose public id differs from the authorized one', async () => {
    const intent = createIntent();
    const claimSpy = vi.spyOn(UploadIntentModel, 'findOneAndUpdate');
    vi.spyOn(UploadIntentModel, 'findOne').mockResolvedValue(intent);

    const app = createTestApp({
      user: admin,
      adminClient: {
        getImage: vi.fn(async () => validMetadata('ecotrash/waste-categories/attacker/asset-1')),
      },
    });

    const response = await request(app)
      .post('/api/uploads/complete')
      .set('Authorization', 'Bearer token')
      .send({ publicId: intent.publicId });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'UPLOAD_ASSET_MISMATCH' } });
    expect(claimSpy).not.toHaveBeenCalled();
  });

  it('removes an uploaded asset that fails validation', async () => {
    const intent = createIntent();
    const deleteImage = vi.fn(async () => undefined);
    vi.spyOn(UploadIntentModel, 'findOne').mockResolvedValue(intent);

    const app = createTestApp({
      user: admin,
      adminClient: {
        getImage: vi.fn(async () =>
          validMetadata('ecotrash/waste-categories/attacker/asset-1'),
        ),
        deleteImage,
      },
    });

    const response = await request(app)
      .post('/api/uploads/complete')
      .set('Authorization', 'Bearer token')
      .send({ publicId: intent.publicId });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'UPLOAD_ASSET_MISMATCH' } });
    expect(deleteImage).toHaveBeenCalledWith(intent.publicId);
  });

  it('rejects expired and already completed authorizations', async () => {
    const expired = createIntent({ expiresAt: new Date(Date.now() - 1_000) });
    vi.spyOn(UploadIntentModel, 'findOne').mockResolvedValueOnce(expired);
    const app = createTestApp({
      user: admin,
      adminClient: { getImage: vi.fn() },
    });

    const expiredResponse = await request(app)
      .post('/api/uploads/complete')
      .set('Authorization', 'Bearer token')
      .send({ publicId: expired.publicId });

    expect(expiredResponse.status).toBe(410);
    expect(expiredResponse.body).toMatchObject({ error: { code: 'UPLOAD_INTENT_EXPIRED' } });

    const completed = createIntent({ status: 'COMPLETED' });
    vi.spyOn(UploadIntentModel, 'findOne').mockResolvedValueOnce(completed);
    const completedResponse = await request(app)
      .post('/api/uploads/complete')
      .set('Authorization', 'Bearer token')
      .send({ publicId: completed.publicId });

    expect(completedResponse.status).toBe(409);
    expect(completedResponse.body).toMatchObject({ error: { code: 'UPLOAD_ALREADY_COMPLETED' } });
  });

  it('cannot complete an upload intent owned by somebody else', async () => {
    const findSpy = vi.spyOn(UploadIntentModel, 'findOne').mockResolvedValue(null);
    const app = createTestApp({
      user: customer,
      adminClient: { getImage: vi.fn() },
    });

    const response = await request(app)
      .post('/api/uploads/complete')
      .set('Authorization', 'Bearer token')
      .send({ publicId: 'ecotrash/waste-categories/someone/asset-1' });

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'UPLOAD_INTENT_NOT_FOUND' } });
    expect(findSpy).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: customer._id }),
    );
  });

  it('rejects a replayed completion when the atomic claim loses', async () => {
    const intent = createIntent();
    const metadata = validMetadata(intent.publicId);
    vi.spyOn(UploadIntentModel, 'findOne').mockResolvedValue(intent);
    vi.spyOn(UploadIntentModel, 'findOneAndUpdate').mockResolvedValue(null);

    const app = createTestApp({
      user: admin,
      adminClient: { getImage: vi.fn(async () => metadata) },
    });

    const response = await request(app)
      .post('/api/uploads/complete')
      .set('Authorization', 'Bearer token')
      .send({ publicId: intent.publicId });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'UPLOAD_ALREADY_COMPLETED' } });
  });

  it('rate limits signature requests per user', async () => {
    vi.spyOn(UploadIntentModel, 'create').mockImplementation((async (input) => {
      return new UploadIntentModel(input as Record<string, unknown>);
    }) as typeof UploadIntentModel.create);
    const app = createTestApp({
      user: admin,
      adminClient: { getImage: vi.fn() },
    });

    const statuses: number[] = [];
    for (let attempt = 0; attempt < 21; attempt += 1) {
      const response = await request(app)
        .post('/api/uploads/signature')
        .set('Authorization', 'Bearer token')
        .send({ purpose: 'WASTE_CATEGORY_IMAGE', mimeType: 'image/png', sizeBytes: 1024 });
      statuses.push(response.status);
    }

    expect(statuses.slice(0, 20).every((status) => status === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
  });
});
