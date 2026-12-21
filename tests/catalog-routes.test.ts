import { Types } from 'mongoose';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { Auth } from '../src/auth/better-auth.js';
import { UserProfileModel } from '../src/models/user-profile.js';
import type { UserProfileDocument } from '../src/models/user-profile.js';
import { WasteCategoryModel } from '../src/models/waste-category.js';
import { createLogger } from '../src/utils/logger.js';

const FRONTEND_ORIGIN = 'http://localhost:3000';

function createTestApp(user: UserProfileDocument) {
  vi.spyOn(UserProfileModel, 'findOne').mockReturnValue(user as never);

  return createApp({
    frontendOrigin: FRONTEND_ORIGIN,
    logger: createLogger('silent'),
    authIntegration: {
      auth: {} as Auth,
      verifyToken: async () => ({ sub: user.authUserId }),
    },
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
});
