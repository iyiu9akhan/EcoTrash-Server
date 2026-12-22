import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { Auth } from '../src/auth/better-auth.js';
import { CollectionRequestModel } from '../src/models/collection-request.js';
import { NotificationModel } from '../src/models/notification.js';
import { ServiceAreaModel } from '../src/models/service-area.js';
import { UserProfileModel } from '../src/models/user-profile.js';
import type { UserProfileDocument } from '../src/models/user-profile.js';
import { WasteCategoryModel } from '../src/models/waste-category.js';
import { createLogger } from '../src/utils/logger.js';

const FRONTEND_ORIGIN = 'http://localhost:3000';

interface LeanChain<T> {
  sort: () => LeanChain<T>;
  skip: () => LeanChain<T>;
  limit: () => LeanChain<T>;
  lean: () => Promise<T>;
}

function leanChain<T>(result: T): LeanChain<T> {
  const chain: LeanChain<T> = {
    sort: () => chain,
    skip: () => chain,
    limit: () => chain,
    lean: async () => result,
  };
  return chain;
}

const customer = new UserProfileModel({
  _id: new Types.ObjectId(),
  authUserId: 'auth_customer_notifications',
  role: 'CUSTOMER',
  isActive: true,
  phone: '+8801700000000',
});

const otherCustomer = new UserProfileModel({
  _id: new Types.ObjectId(),
  authUserId: 'auth_other_notifications',
  role: 'CUSTOMER',
  isActive: true,
});

function createTestApp(user: UserProfileDocument = customer) {
  vi.spyOn(UserProfileModel, 'findOne').mockResolvedValue(user as never);

  return createApp({
    frontendOrigin: FRONTEND_ORIGIN,
    logger: createLogger('silent'),
    authIntegration: {
      auth: {} as Auth,
      verifyToken: async () => ({ sub: user.authUserId }),
    },
  });
}

function notificationDocument(overrides: Record<string, unknown> = {}) {
  return {
    _id: new Types.ObjectId(),
    userId: customer._id,
    type: 'REQUEST_APPROVED',
    title: 'Pickup request approved',
    message: 'Your request was approved.',
    isRead: false,
    collectionRequestId: new Types.ObjectId(),
    createdAt: new Date('2026-12-20T10:00:00Z'),
    updatedAt: new Date('2026-12-20T10:00:00Z'),
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Phase 14: owner-scoped notification API', () => {
  it('lists only the authenticated user notifications and returns an unread count', async () => {
    const found = notificationDocument();
    const findSpy = vi
      .spyOn(NotificationModel, 'find')
      .mockReturnValue(leanChain([found]) as never);
    const countSpy = vi
      .spyOn(NotificationModel, 'countDocuments')
      .mockResolvedValueOnce(1 as never)
      .mockResolvedValueOnce(1 as never);

    const app = createTestApp();
    const response = await request(app)
      .get('/api/notifications?limit=5')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      notifications: [{ id: String(found._id), title: 'Pickup request approved', isRead: false }],
      unreadCount: 1,
      pagination: { total: 1 },
    });
    expect(response.body.notifications[0].userId).toBeUndefined();

    expect(findSpy.mock.calls[0]?.[0]).toEqual({ userId: customer._id });
    expect(countSpy.mock.calls[0]?.[0]).toEqual({ userId: customer._id });
    expect(countSpy.mock.calls[1]?.[0]).toEqual({ userId: customer._id, isRead: false });
  });

  it('applies the optional read filter only on top of the owner filter', async () => {
    const findSpy = vi.spyOn(NotificationModel, 'find').mockReturnValue(leanChain([]) as never);
    vi.spyOn(NotificationModel, 'countDocuments').mockResolvedValue(0 as never);

    const app = createTestApp();
    const response = await request(app)
      .get('/api/notifications?isRead=false&type=REQUEST_APPROVED')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(findSpy.mock.calls[0]?.[0]).toEqual({
      userId: customer._id,
      isRead: false,
      type: 'REQUEST_APPROVED',
    });
  });

  it('marks only an owned notification as read', async () => {
    const target = notificationDocument();
    const updateSpy = vi
      .spyOn(NotificationModel, 'findOneAndUpdate')
      .mockReturnValue(
        leanChain(
          notificationDocument({ _id: target._id, isRead: true, readAt: new Date() }),
        ) as never,
      );

    const app = createTestApp();
    const response = await request(app)
      .patch(`/api/notifications/${String(target._id)}/read`)
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(response.body.notification).toMatchObject({ id: String(target._id), isRead: true });

    const [filter, update] = updateSpy.mock.calls[0]!;
    expect(String((filter as unknown as Record<string, unknown>)['_id'])).toBe(String(target._id));
    expect((filter as unknown as Record<string, unknown>)['userId']).toEqual(customer._id);
    expect(update).toMatchObject({ $set: { isRead: true, readAt: expect.any(Date) } });
  });

  it('answers 404 for another user notification instead of reading or updating it', async () => {
    const foreign = notificationDocument({ userId: otherCustomer._id });
    const updateSpy = vi
      .spyOn(NotificationModel, 'findOneAndUpdate')
      .mockReturnValue(leanChain(null) as never);

    const app = createTestApp();
    const response = await request(app)
      .patch(`/api/notifications/${String(foreign._id)}/read`)
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'NOTIFICATION_NOT_FOUND' } });
    // The query is owner-scoped, so the foreign document can never match.
    expect((updateSpy.mock.calls[0]?.[0] as unknown as Record<string, unknown>)['userId']).toEqual(
      customer._id,
    );
  });

  it('marks all unread notifications read for the authenticated user only', async () => {
    const updateSpy = vi
      .spyOn(NotificationModel, 'updateMany')
      .mockResolvedValue({ modifiedCount: 3 } as never);

    const app = createTestApp();
    const response = await request(app)
      .patch('/api/notifications/read-all')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ updated: 3, unreadCount: 0 });
    expect(updateSpy.mock.calls[0]?.[0]).toEqual({ userId: customer._id, isRead: false });
  });

  it('rejects malformed notification ids', async () => {
    const app = createTestApp();
    const response = await request(app)
      .patch('/api/notifications/not-an-object-id/read')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(400);
  });
});

describe('Phase 14: request-submitted notification', () => {
  it('stores a customer confirmation and one deduplicated notification per active admin', async () => {
    const categoryId = new Types.ObjectId();
    const areaId = new Types.ObjectId();
    const adminId = new Types.ObjectId();

    vi.spyOn(ServiceAreaModel, 'findOne').mockReturnValue({
      select: () => ({
        lean: async () => ({ _id: areaId, name: 'Central Dhaka', code: 'DOWNTOWN' }),
      }),
    } as never);
    vi.spyOn(WasteCategoryModel, 'find').mockReturnValue({
      lean: async () => [
        { _id: categoryId, name: 'Plastic', pricePerKg: 20, isActive: true },
      ],
    } as never);
    const adminFindSpy = vi.spyOn(UserProfileModel, 'find').mockReturnValue({
      select: () => ({
        // The same admin twice must still produce a single notification.
        lean: async () => [{ _id: adminId }, { _id: adminId }],
      }),
    } as never);
    vi.spyOn(CollectionRequestModel, 'create').mockImplementation((async (
      data: Record<string, unknown>,
    ) =>
      new CollectionRequestModel({
        ...data,
        _id: new Types.ObjectId(),
        requestNumber: 'ET-261223-ABC123',
      })) as never);
    const notifySpy = vi.spyOn(NotificationModel, 'create').mockResolvedValue([] as never);

    const app = createTestApp();
    const futureDate = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const response = await request(app)
      .post('/api/collection-requests')
      .set('Authorization', 'Bearer token')
      .send({
        items: [{ categoryId: String(categoryId), estimatedWeightKg: 2 }],
        serviceAreaId: String(areaId),
        pickupAddress: 'House 12, Road 5, Dhanmondi, Dhaka',
        preferredDate: futureDate,
        preferredTimeSlot: '09:00-12:00',
      });

    expect(response.status).toBe(201);
    expect(adminFindSpy).toHaveBeenCalledWith({ role: 'ADMIN', isActive: true });
    expect(notifySpy).toHaveBeenCalledTimes(2);
    expect(notifySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: customer._id,
        type: 'REQUEST_SUBMITTED',
        collectionRequestId: expect.anything(),
        isRead: false,
      }),
    );
    expect(notifySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: adminId,
        type: 'REQUEST_SUBMITTED',
        title: 'New pickup request',
        collectionRequestId: expect.anything(),
        isRead: false,
      }),
    );
  });
});
