import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { Auth } from '../src/auth/better-auth.js';
import { CollectionRequestModel } from '../src/models/collection-request.js';
import { NotificationModel } from '../src/models/notification.js';
import { PaymentModel } from '../src/models/payment.js';
import { RecyclingCenterModel } from '../src/models/recycling-center.js';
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
  select: () => LeanChain<T>;
  lean: () => Promise<T>;
}

function leanChain<T>(result: T): LeanChain<T> {
  const chain: LeanChain<T> = {
    sort: () => chain,
    skip: () => chain,
    limit: () => chain,
    select: () => chain,
    lean: async () => result,
  };
  return chain;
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

function operatorProfile(active = true) {
  return new UserProfileModel({
    _id: new Types.ObjectId(),
    authUserId: `auth_operator_${active ? 'active' : 'inactive'}`,
    role: 'OPERATOR',
    isActive: active,
    phone: '+8801700000001',
  });
}

function createTestApp(user: UserProfileDocument, operator?: UserProfileDocument) {
  vi.spyOn(UserProfileModel, 'findOne').mockImplementation(((filter: Record<string, unknown>) => {
    if (filter?.['role'] === 'OPERATOR') {
      return Promise.resolve(operator ?? null);
    }
    return Promise.resolve(user);
  }) as never);

  return createApp({
    frontendOrigin: FRONTEND_ORIGIN,
    logger: createLogger('silent'),
    authIntegration: {
      auth: {} as Auth,
      verifyToken: async () => ({ sub: user.authUserId }),
    },
  });
}

function requestDocument(
  overrides: Partial<{
    status: 'REQUESTED' | 'APPROVED' | 'SCHEDULED' | 'COLLECTED' | 'COMPLETED' | 'REJECTED';
    operatorId: Types.ObjectId;
    collectedAt: Date;
    paymentStatus: 'UNPAID' | 'PAID';
    rejectionReason: string;
  }> = {},
) {
  return new CollectionRequestModel({
    _id: new Types.ObjectId(),
    requestNumber: 'ET-261220-ABC123',
    customerId: customer._id,
    customerSnapshot: {
      profileId: customer._id,
      authUserId: customer.authUserId,
      name: 'Phase Nine Customer',
      email: 'customer@ecotrash.example',
    },
    serviceAreaId: new Types.ObjectId(),
    pickupAddress: 'House 12, Road 5, Dhanmondi, Dhaka 1205',
    status: overrides.status ?? 'REQUESTED',
    paymentStatus: overrides.paymentStatus ?? 'UNPAID',
    items: [
      {
        categoryId: new Types.ObjectId(),
        categoryName: 'Plastic',
        unitPriceAtRequest: 10,
        estimatedWeightKg: 2,
      },
    ],
    estimatedTotal: 20,
    currency: 'BDT',
    statusHistory: [{ status: overrides.status ?? 'REQUESTED', changedAt: new Date() }],
    ...(overrides.operatorId ? { operatorId: overrides.operatorId } : {}),
    ...(overrides.collectedAt ? { collectedAt: overrides.collectedAt } : {}),
    ...(overrides.rejectionReason ? { rejectionReason: overrides.rejectionReason } : {}),
  });
}

function mockSerializationLookups(operator?: UserProfileDocument) {
  vi.spyOn(ServiceAreaModel, 'findById').mockReturnValue(
    leanChain({ name: 'Central Dhaka', code: 'DOWNTOWN' }) as never,
  );
  vi.spyOn(UserProfileModel, 'findById').mockReturnValue(
    Promise.resolve(operator ?? null) as never,
  );
  vi.spyOn(NotificationModel, 'create').mockResolvedValue([] as never);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('admin authorization', () => {
  it('forbids a CUSTOMER from the admin overview and request queue', async () => {
    const app = createTestApp(customer);

    const overview = await request(app)
      .get('/api/admin/overview')
      .set('Authorization', 'Bearer token');
    const queue = await request(app)
      .get('/api/admin/collection-requests')
      .set('Authorization', 'Bearer token');

    expect(overview.status).toBe(403);
    expect(overview.body).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(queue.status).toBe(403);
    expect(queue.body).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });

  it('returns platform metrics for an ADMIN', async () => {
    vi.spyOn(CollectionRequestModel, 'aggregate')
      .mockResolvedValueOnce([
        { _id: 'REQUESTED', count: 2 },
        { _id: 'APPROVED', count: 1 },
      ] as never)
      .mockResolvedValueOnce([{ collectedKg: 12.5, recycledKg: 4.25 }] as never);
    vi.spyOn(PaymentModel, 'aggregate').mockResolvedValue([{ revenue: 450 }] as never);
    vi.spyOn(CollectionRequestModel, 'countDocuments').mockResolvedValue(3 as never);
    vi.spyOn(UserProfileModel, 'countDocuments').mockResolvedValue(1 as never);
    vi.spyOn(ServiceAreaModel, 'countDocuments').mockResolvedValue(3 as never);
    vi.spyOn(WasteCategoryModel, 'countDocuments').mockResolvedValue(6 as never);
    vi.spyOn(RecyclingCenterModel, 'countDocuments').mockResolvedValue(3 as never);

    const app = createTestApp(admin);
    const response = await request(app)
      .get('/api/admin/overview')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      summary: {
        requests: {
          total: 3,
          pendingReview: 2,
          byStatus: { REQUESTED: 2, APPROVED: 1, REJECTED: 0 },
        },
        customers: { total: 1 },
        operators: { active: 1, total: 1 },
        serviceAreas: { active: 3, total: 3 },
        waste: { collectedKg: 12.5, recycledKg: 4.25 },
        revenue: { total: 450 },
      },
    });
  });
});

describe('admin collection request queue', () => {
  it('applies search, status, area filters and an allowlisted sort', async () => {
    const findSpy = vi
      .spyOn(CollectionRequestModel, 'find')
      .mockReturnValue(leanChain([]) as never);
    vi.spyOn(CollectionRequestModel, 'countDocuments').mockResolvedValue(0 as never);
    const areaId = new Types.ObjectId();

    const app = createTestApp(admin);
    const response = await request(app)
      .get(
        `/api/admin/collection-requests?q=ET-26&status=REQUESTED&serviceAreaId=${String(areaId)}&sort=estimatedTotal&order=asc`,
      )
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ requests: [], pagination: { total: 0 } });
    expect(findSpy.mock.calls[0]?.[0]).toMatchObject({
      status: 'REQUESTED',
      serviceAreaId: areaId,
      $or: expect.arrayContaining([{ requestNumber: expect.any(RegExp) }]),
    });
  });

  it('clamps an out-of-range page and limit instead of rejecting them', async () => {
    vi.spyOn(CollectionRequestModel, 'find').mockReturnValue(leanChain([]) as never);
    const countSpy = vi
      .spyOn(CollectionRequestModel, 'countDocuments')
      .mockResolvedValue(250 as never);

    const app = createTestApp(admin);
    const response = await request(app)
      .get('/api/admin/collection-requests?page=0&limit=1000')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(countSpy).toHaveBeenCalledTimes(1);
    expect(response.body.pagination).toEqual({ page: 1, limit: 100, total: 250, pages: 3 });
  });

  it('rejects an unknown sort field', async () => {
    const app = createTestApp(admin);
    const response = await request(app)
      .get('/api/admin/collection-requests?sort=password')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });
});

describe('admin request review actions', () => {
  it('approves a REQUESTED request by assigning an active operator', async () => {
    const operator = operatorProfile(true);
    const approved = requestDocument({
      status: 'APPROVED',
      operatorId: operator._id,
    });
    const updateSpy = vi
      .spyOn(CollectionRequestModel, 'findOneAndUpdate')
      .mockReturnValue(leanChain(approved) as never);
    mockSerializationLookups(operator);

    const app = createTestApp(admin, operator);
    const response = await request(app)
      .post(`/api/admin/collection-requests/${String(approved._id)}/approve`)
      .set('Authorization', 'Bearer token')
      .send({ operatorId: String(operator._id) });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      request: { status: 'APPROVED', operator: { id: String(operator._id) } },
    });
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'REQUESTED' }),
      expect.objectContaining({
        $set: expect.objectContaining({
          status: 'APPROVED',
          operatorId: operator._id,
        }),
        $push: expect.objectContaining({
          statusHistory: expect.objectContaining({ status: 'APPROVED' }),
        }),
      }),
      expect.anything(),
    );
    expect(NotificationModel.create).toHaveBeenCalledTimes(2);
  });

  it('refuses to assign an inactive operator', async () => {
    const inactive = operatorProfile(false);
    const findOneAndUpdate = vi.spyOn(CollectionRequestModel, 'findOneAndUpdate');

    const app = createTestApp(admin, inactive);
    const response = await request(app)
      .post(`/api/admin/collection-requests/${String(new Types.ObjectId())}/approve`)
      .set('Authorization', 'Bearer token')
      .send({ operatorId: String(inactive._id) });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'OPERATOR_INACTIVE' } });
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('requires a rejection reason and records it in the timeline', async () => {
    const app = createTestApp(admin);
    const missingReason = await request(app)
      .post(`/api/admin/collection-requests/${String(new Types.ObjectId())}/reject`)
      .set('Authorization', 'Bearer token')
      .send({});

    expect(missingReason.status).toBe(400);

    const operator = operatorProfile(true);
    const rejected = requestDocument({
      status: 'REJECTED',
      operatorId: operator._id,
      rejectionReason: 'Area not covered this week',
    });
    const updateSpy = vi
      .spyOn(CollectionRequestModel, 'findOneAndUpdate')
      .mockReturnValue(leanChain(rejected) as never);
    mockSerializationLookups(operator);

    const withOperator = createTestApp(admin, operator);
    const response = await request(withOperator)
      .post(`/api/admin/collection-requests/${String(rejected._id)}/reject`)
      .set('Authorization', 'Bearer token')
      .send({ reason: 'Area not covered this week' });

    expect(response.status).toBe(200);
    expect(response.body.request).toMatchObject({
      status: 'REJECTED',
      rejectionReason: 'Area not covered this week',
    });
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ status: { $in: ['REQUESTED', 'APPROVED'] } }),
      expect.objectContaining({
        $set: expect.objectContaining({
          status: 'REJECTED',
          rejectionReason: 'Area not covered this week',
        }),
      }),
      expect.anything(),
    );
  });

  it('reassigns only before collection begins', async () => {
    const operator = operatorProfile(true);
    const collected = requestDocument({
      status: 'COLLECTED',
      operatorId: new Types.ObjectId(),
      collectedAt: new Date(),
    });
    vi.spyOn(CollectionRequestModel, 'findById').mockReturnValue(
      leanChain({
        status: collected.status,
        operatorId: collected.operatorId,
        collectedAt: collected.collectedAt,
      }) as never,
    );

    const app = createTestApp(admin, operator);
    const response = await request(app)
      .post(`/api/admin/collection-requests/${String(collected._id)}/reassign`)
      .set('Authorization', 'Bearer token')
      .send({ operatorId: String(operator._id) });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'INVALID_REQUEST_STATUS' } });
  });
});

describe('admin request deletion safety', () => {
  it('refuses to delete a request with collection or payment history', async () => {
    vi.spyOn(CollectionRequestModel, 'findById').mockReturnValue(
      leanChain({
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        collectedAt: new Date(),
      }) as never,
    );
    vi.spyOn(PaymentModel, 'exists').mockResolvedValue(null);

    const app = createTestApp(admin);
    const response = await request(app)
      .delete(`/api/admin/collection-requests/${String(new Types.ObjectId())}`)
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'REQUEST_HAS_HISTORY' } });
  });

  it('deletes an unreviewed request with no history', async () => {
    vi.spyOn(CollectionRequestModel, 'findById').mockReturnValue(
      leanChain({ status: 'REQUESTED', paymentStatus: 'UNPAID' }) as never,
    );
    vi.spyOn(PaymentModel, 'exists').mockResolvedValue(null);
    const deleteSpy = vi
      .spyOn(CollectionRequestModel, 'findByIdAndDelete')
      .mockResolvedValue(requestDocument() as never);

    const app = createTestApp(admin);
    const response = await request(app)
      .delete(`/api/admin/collection-requests/${String(new Types.ObjectId())}`)
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(204);
    expect(deleteSpy).toHaveBeenCalled();
  });
});


