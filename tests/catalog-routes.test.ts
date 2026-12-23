import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { Auth } from '../src/auth/better-auth.js';
import { RecyclingCenterModel } from '../src/models/recycling-center.js';
import { UploadIntentModel } from '../src/models/upload-intent.js';
import { UserProfileModel } from '../src/models/user-profile.js';
import type { UserProfileDocument } from '../src/models/user-profile.js';
import { WasteCategoryModel } from '../src/models/waste-category.js';
import { buildCategoryUpdate } from '../src/routes/categories.js';
import type { UploadIntegration } from '../src/services/cloudinary.js';
import { createLogger } from '../src/utils/logger.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const FRONTEND_ORIGIN = 'http://localhost:3000';

function createTestApp(user: UserProfileDocument, uploadIntegration?: UploadIntegration) {
  vi.spyOn(UserProfileModel, 'findOne').mockReturnValue(user as never);

  return createApp({
    frontendOrigin: FRONTEND_ORIGIN,
    logger: createLogger('silent'),
    authIntegration: {
      auth: {} as Auth,
      verifyToken: async () => ({ sub: user.authUserId }),
    },
    ...(uploadIntegration ? { uploadIntegration } : {}),
  });
}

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

describe('category routes', () => {
  it('lets an ADMIN create a category with a local image', async () => {
    const category = new WasteCategoryModel({
      _id: new Types.ObjectId(),
      name: 'Plastic',
      image: '/images/categories/plastic.png',
      pricePerKg: 0.5,
      isActive: true,
    });
    const createSpy = vi
      .spyOn(WasteCategoryModel, 'create')
      .mockResolvedValue(category as never);
    const app = createTestApp(admin);

    const response = await request(app)
      .post('/api/categories')
      .set('Authorization', 'Bearer token')
      .send({ name: 'Plastic', pricePerKg: 0.5, image: '/images/categories/plastic.png' });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      category: { id: String(category._id), name: 'Plastic', isActive: true },
    });
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({ image: '/images/categories/plastic.png' }),
    );
  });

  it('forbids a CUSTOMER from creating a category', async () => {
    const app = createTestApp(customer);

    const response = await request(app)
      .post('/api/categories')
      .set('Authorization', 'Bearer token')
      .send({ name: 'Plastic', pricePerKg: 0.5, image: '/images/categories/plastic.png' });

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });

  it('rejects an arbitrary remote image URL', async () => {
    const app = createTestApp(admin);

    const response = await request(app)
      .post('/api/categories')
      .set('Authorization', 'Bearer token')
      .send({ name: 'Plastic', pricePerKg: 0.5, image: 'https://evil.example/tracker.png' });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'UNTRUSTED_IMAGE_URL' } });
  });

  it('requires ADMIN for /api/admin aliases even on reads', async () => {
    const app = createTestApp(customer);

    const response = await request(app)
      .get('/api/admin/categories')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });

  function mockCategoryList(category: { _id: Types.ObjectId }): ReturnType<typeof vi.spyOn> {
    const findSpy = vi.spyOn(WasteCategoryModel, 'find').mockReturnValue({
      sort: () => ({
        skip: () => ({
          limit: () => ({ lean: async () => [category] }),
        }),
      }),
    } as never);
    vi.spyOn(WasteCategoryModel, 'countDocuments').mockResolvedValue(1 as never);
    return findSpy;
  }

  it('serves anonymous category reads with an active-only, minimal projection', async () => {
    const category = new WasteCategoryModel({
      _id: new Types.ObjectId(),
      name: 'Plastic',
      image: '/images/categories/plastic.png',
      imagePublicId: 'ecotrash/waste-categories/admin/asset-1',
      pricePerKg: 0.5,
      isActive: true,
    });
    const findSpy = mockCategoryList(category);

    const response = await request(createTestApp(customer)).get('/api/categories');

    expect(response.status).toBe(200);
    expect(findSpy).toHaveBeenCalledWith({ isActive: true });
    expect(response.body.categories[0]).toMatchObject({
      id: String(category._id),
      name: 'Plastic',
    });
    expect(response.body.categories[0].imagePublicId).toBeUndefined();
  });

  it('keeps internal fields on the ADMIN category alias', async () => {
    const category = new WasteCategoryModel({
      _id: new Types.ObjectId(),
      name: 'Plastic',
      image: '/images/categories/plastic.png',
      imagePublicId: 'ecotrash/waste-categories/admin/asset-1',
      pricePerKg: 0.5,
      isActive: true,
    });
    mockCategoryList(category);

    const response = await request(createTestApp(admin))
      .get('/api/admin/categories')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(response.body.categories[0].imagePublicId).toBe(
      'ecotrash/waste-categories/admin/asset-1',
    );
  });

  it('hides recycling-center contact details from anonymous reads', async () => {
    const center = new RecyclingCenterModel({
      _id: new Types.ObjectId(),
      name: 'Central Hub',
      code: 'RC-CENTRAL',
      serviceAreaId: new Types.ObjectId(),
      address: '27 Motijheel Commercial Area, Dhaka',
      contactPhone: '+8801700000000',
      contactEmail: 'central@ecotrash.example',
      acceptedCategoryIds: [],
      isActive: true,
    });
    vi.spyOn(RecyclingCenterModel, 'find').mockReturnValue({
      sort: () => ({
        skip: () => ({
          limit: () => ({ lean: async () => [center] }),
        }),
      }),
    } as never);
    vi.spyOn(RecyclingCenterModel, 'countDocuments').mockResolvedValue(1 as never);

    const response = await request(createTestApp(customer)).get('/api/recycling-centers');

    expect(response.status).toBe(200);
    expect(response.body.recyclingCenters[0]).toMatchObject({
      id: String(center._id),
      name: 'Central Hub',
    });
    expect(response.body.recyclingCenters[0].contactPhone).toBeUndefined();
    expect(response.body.recyclingCenters[0].contactEmail).toBeUndefined();
  });

  it('answers 404 for an inactive category on the anonymous detail route', async () => {
    const findOne = vi
      .spyOn(WasteCategoryModel, 'findOne')
      .mockReturnValue({ lean: async () => null } as never);

    const response = await request(createTestApp(customer)).get(
      `/api/categories/${String(new Types.ObjectId())}`,
    );

    expect(response.status).toBe(404);
    expect(findOne).toHaveBeenCalledWith({ _id: expect.any(String), isActive: true });
  });

  it('lists inactive categories for ADMIN and reactivates them', async () => {
    const inactive = new WasteCategoryModel({
      _id: new Types.ObjectId(),
      name: 'Glass',
      image: '/images/categories/glass.png',
      pricePerKg: 0.15,
      isActive: false,
    });
    const findSpy = mockCategoryList(inactive);
    const app = createTestApp(admin);

    const list = await request(app)
      .get('/api/admin/categories?isActive=false')
      .set('Authorization', 'Bearer token');

    expect(list.status).toBe(200);
    expect(findSpy).toHaveBeenCalledWith({ isActive: false });
    expect(list.body.categories[0]).toMatchObject({ name: 'Glass', isActive: false });

    const updateSpy = vi.spyOn(WasteCategoryModel, 'findByIdAndUpdate').mockReturnValue({
      lean: async () => ({
        _id: inactive._id,
        name: inactive.name,
        image: inactive.image,
        pricePerKg: inactive.pricePerKg,
        isActive: true,
      }),
    } as never);

    const toggle = await request(app)
      .patch(`/api/categories/${String(inactive._id)}`)
      .set('Authorization', 'Bearer token')
      .send({ isActive: true });

    expect(toggle.status).toBe(200);
    expect(updateSpy).toHaveBeenCalledWith(
      String(inactive._id),
      { $set: { isActive: true } },
      expect.anything(),
    );
    expect(toggle.body.category.isActive).toBe(true);
  });

  it('builds an allowlisted partial update and never injects isActive', () => {
    expect(buildCategoryUpdate({ name: 'Renamed' } as never)).toEqual({ name: 'Renamed' });
    expect(buildCategoryUpdate({ pricePerKg: 3 } as never)).toEqual({ pricePerKg: 3 });
    expect(buildCategoryUpdate({ isActive: false } as never)).toEqual({ isActive: false });
    expect(buildCategoryUpdate({} as never)).toEqual({});
  });

  it('replaces an image without touching isActive and deletes only the old asset', async () => {
    const categoryId = new Types.ObjectId();
    const oldPublicId = 'ecotrash/waste-categories/admin/old';
    const newPublicId = 'ecotrash/waste-categories/admin/new';
    const newUrl = `https://res.cloudinary.com/demo/image/upload/${newPublicId}.png`;

    vi.spyOn(UploadIntentModel, 'findOne').mockResolvedValue({
      publicId: newPublicId,
      secureUrl: newUrl,
      format: 'png',
    } as never);
    vi.spyOn(WasteCategoryModel, 'findById').mockReturnValue({
      select: () => ({ lean: async () => ({ imagePublicId: oldPublicId }) }),
    } as never);
    vi.spyOn(WasteCategoryModel, 'exists').mockResolvedValue(null as never);
    const deleteImage = vi.fn(async () => undefined);
    const updateSpy = vi.spyOn(WasteCategoryModel, 'findByIdAndUpdate').mockReturnValue({
      lean: async () => ({
        _id: categoryId,
        name: 'Plastic',
        image: newUrl,
        imagePublicId: newPublicId,
        pricePerKg: 0.5,
        isActive: false,
      }),
    } as never);

    const app = createTestApp(admin, {
      config: {
        cloudName: 'demo',
        apiKey: 'key',
        apiSecret: 'secret',
        folderRoot: 'ecotrash',
        uploadTtlSeconds: 300,
      },
      adminClient: { getImage: vi.fn(), deleteImage },
    });

    const response = await request(app)
      .patch(`/api/categories/${String(categoryId)}`)
      .set('Authorization', 'Bearer token')
      .send({ image: newUrl, imagePublicId: newPublicId });

    expect(response.status).toBe(200);
    const [, update] = updateSpy.mock.calls[0] as unknown as [
      unknown,
      { $set: Record<string, unknown> },
    ];
    expect(update.$set).not.toHaveProperty('isActive');
    expect(deleteImage).toHaveBeenCalledWith(oldPublicId);
    expect(response.body.category.isActive).toBe(false);
  });
});
