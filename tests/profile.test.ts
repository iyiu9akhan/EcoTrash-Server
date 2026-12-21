import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { Auth } from '../src/auth/better-auth.js';
import { UserProfileModel } from '../src/models/user-profile.js';
import type { UserProfileDocument } from '../src/models/user-profile.js';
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

const customer = new UserProfileModel({
  _id: new Types.ObjectId(),
  authUserId: 'auth_customer',
  role: 'CUSTOMER',
  isActive: true,
  phone: '+8801700000000',
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('profile routes', () => {
  it('returns the authenticated profile', async () => {
    const app = createTestApp(customer);
    const response = await request(app)
      .get('/api/me')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(response.body.user).toMatchObject({
      id: String(customer._id),
      role: 'CUSTOMER',
      phone: '+8801700000000',
    });
  });

  it('updates only the authenticated user phone', async () => {
    const updated = new UserProfileModel({
      _id: customer._id,
      authUserId: customer.authUserId,
      role: 'CUSTOMER',
      isActive: true,
      phone: '+8801711111111',
    });
    const updateSpy = vi
      .spyOn(UserProfileModel, 'findByIdAndUpdate')
      .mockResolvedValue(updated as never);

    const app = createTestApp(customer);
    const response = await request(app)
      .patch('/api/me')
      .set('Authorization', 'Bearer token')
      .send({ phone: '+8801711111111' });

    expect(response.status).toBe(200);
    expect(response.body.user.phone).toBe('+8801711111111');
    expect(updateSpy.mock.calls[0]?.[0]).toEqual(customer._id);
  });

  it('clears the profile image when the client sends explicit nulls', async () => {
    const updated = new UserProfileModel({
      _id: customer._id,
      authUserId: customer.authUserId,
      role: 'CUSTOMER',
      isActive: true,
    });
    const updateSpy = vi
      .spyOn(UserProfileModel, 'findByIdAndUpdate')
      .mockResolvedValue(updated as never);

    const app = createTestApp(customer);
    const response = await request(app)
      .patch('/api/me')
      .set('Authorization', 'Bearer token')
      .send({ profileImage: null, profileImagePublicId: null });

    expect(response.status).toBe(200);
    expect(response.body.user.profileImage).toBeNull();
    expect(response.body.user.profileImagePublicId).toBeNull();

    const update = updateSpy.mock.calls[0]?.[1] as {
      $set?: Record<string, unknown>;
      $unset?: Record<string, unknown>;
    };
    expect(update.$set).toEqual({});
    expect(update.$unset).toEqual({ profileImage: 1, profileImagePublicId: 1 });
  });

  it('does not touch the profile image when it is omitted', async () => {
    const updated = new UserProfileModel({
      _id: customer._id,
      authUserId: customer.authUserId,
      role: 'CUSTOMER',
      isActive: true,
      phone: '+8801711111111',
    });
    const updateSpy = vi
      .spyOn(UserProfileModel, 'findByIdAndUpdate')
      .mockResolvedValue(updated as never);

    const app = createTestApp(customer);
    const response = await request(app)
      .patch('/api/me')
      .set('Authorization', 'Bearer token')
      .send({ phone: '+8801711111111' });

    expect(response.status).toBe(200);
    const update = updateSpy.mock.calls[0]?.[1] as {
      $set?: Record<string, unknown>;
      $unset?: Record<string, unknown>;
    };
    expect(update.$set).toEqual({ phone: '+8801711111111' });
    expect(update.$unset).toBeUndefined();
  });

  it('rejects role, active state and assignment changes', async () => {
    const app = createTestApp(customer);

    for (const body of [
      { role: 'ADMIN' },
      { isActive: false },
      { serviceAreaId: String(new Types.ObjectId()) },
      { authUserId: 'someone-else' },
    ]) {
      const response = await request(app)
        .patch('/api/me')
        .set('Authorization', 'Bearer token')
        .send(body);

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    }
  });
});
