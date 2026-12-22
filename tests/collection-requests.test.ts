import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { Auth } from '../src/auth/better-auth.js';
import { CollectionRequestModel } from '../src/models/collection-request.js';
import { NotificationModel } from '../src/models/notification.js';
import { PaymentModel } from '../src/models/payment.js';
import { ServiceAreaModel } from '../src/models/service-area.js';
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
      verifyToken: async () => ({
        sub: user.authUserId,
        name: 'Phase Eight Customer',
        email: 'customer@ecotrash.example',
      }),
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

function dhakaDateAfter(days: number): string {
  const date = new Date(Date.now() + days * 86_400_000);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const part = (type: string): string => parts.find((entry) => entry.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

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

function validCreateBody(categoryId: Types.ObjectId, areaId: Types.ObjectId) {
  return {
    items: [
      {
        categoryId: String(categoryId),
        estimatedWeightKg: 4,
        description: 'Rinsed bottles',
      },
    ],
    serviceAreaId: String(areaId),
    pickupAddress: 'House 12, Road 5, Dhanmondi, Dhaka 1205',
    preferredDate: dhakaDateAfter(2),
    preferredTimeSlot: '09:00-12:00',
    instructions: 'Call before arriving',
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('collection request creation', () => {
  it('recalculates category snapshots and the saved price on the server', async () => {
    const categoryId = new Types.ObjectId();
    const areaId = new Types.ObjectId();
    vi.spyOn(ServiceAreaModel, 'findOne').mockReturnValue(
      leanChain({ _id: areaId, name: 'Central Dhaka', code: 'DOWNTOWN' }) as never,
    );
    vi.spyOn(WasteCategoryModel, 'find').mockReturnValue(
      leanChain([{ _id: categoryId, name: 'Plastic', pricePerKg: 12.5, isActive: true }]) as never,
    );
    vi.spyOn(UserProfileModel, 'find').mockReturnValue({
      select: () => ({ lean: async () => [] }),
    } as never);
    const createSpy = vi.spyOn(CollectionRequestModel, 'create').mockImplementation(((
      data: Record<string, unknown>,
    ) =>
      Promise.resolve(
        new CollectionRequestModel({ ...data, _id: new Types.ObjectId() }),
      )) as never);
    vi.spyOn(NotificationModel, 'create').mockResolvedValue([] as never);

    const app = createTestApp(customer);
    const response = await request(app)
      .post('/api/collection-requests')
      .set('Authorization', 'Bearer token')
      .send(validCreateBody(categoryId, areaId));

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      request: {
        status: 'REQUESTED',
        paymentStatus: 'UNPAID',
        estimatedTotal: 50,
        currency: 'BDT',
        serviceArea: { name: 'Central Dhaka', code: 'DOWNTOWN' },
        items: [
          {
            categoryName: 'Plastic',
            unitPriceAtRequest: 12.5,
            estimatedWeightKg: 4,
            estimatedLineTotal: 50,
          },
        ],
      },
    });
    expect(response.body.request.requestNumber).toMatch(/^ET-\d{6}-[A-F0-9]{6}$/);
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: customer._id,
        estimatedTotal: 50,
        status: 'REQUESTED',
        paymentStatus: 'UNPAID',
        customerSnapshot: expect.objectContaining({
          authUserId: customer.authUserId,
          email: 'customer@ecotrash.example',
        }),
        statusHistory: [
          expect.objectContaining({ status: 'REQUESTED' }),
        ],
      }),
    );
  });

  it('rejects client-supplied customer, status, price and fee fields', async () => {
    const app = createTestApp(customer);
    const response = await request(app)
      .post('/api/collection-requests')
      .set('Authorization', 'Bearer token')
      .send({
        ...validCreateBody(new Types.ObjectId(), new Types.ObjectId()),
        customerId: String(customer._id),
        customerRef: 'someone-else',
        operator: 'someone',
        requestNumber: 'ET-HACKED',
        status: 'PAID',
        estimatedTotal: 1,
        finalAmount: 1,
        paymentStatus: 'PAID',
      });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });

  it('rejects client-supplied item price and category-name snapshots', async () => {
    const app = createTestApp(customer);
    const response = await request(app)
      .post('/api/collection-requests')
      .set('Authorization', 'Bearer token')
      .send({
        ...validCreateBody(new Types.ObjectId(), new Types.ObjectId()),
        items: [
          {
            categoryId: String(new Types.ObjectId()),
            estimatedWeightKg: 1,
            unitPriceAtRequest: 0.01,
            categoryName: 'Fake category',
          },
        ],
      });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });

  it('rejects an inactive category', async () => {
    const areaId = new Types.ObjectId();
    vi.spyOn(ServiceAreaModel, 'findOne').mockReturnValue(
      leanChain({ _id: areaId, name: 'Central Dhaka', code: 'DOWNTOWN' }) as never,
    );
    vi.spyOn(WasteCategoryModel, 'find').mockReturnValue(leanChain([]) as never);

    const app = createTestApp(customer);
    const response = await request(app)
      .post('/api/collection-requests')
      .set('Authorization', 'Bearer token')
      .send(validCreateBody(new Types.ObjectId(), areaId));

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'CATEGORY_UNAVAILABLE' } });
  });

  it('rejects a duplicate category in one request', async () => {
    const app = createTestApp(customer);
    const categoryId = String(new Types.ObjectId());
    const base = validCreateBody(new Types.ObjectId(), new Types.ObjectId());
    const body = {
      ...base,
      items: [
        { categoryId, estimatedWeightKg: 1 },
        { categoryId, estimatedWeightKg: 2 },
      ],
    };

    const response = await request(app)
      .post('/api/collection-requests')
      .set('Authorization', 'Bearer token')
      .send(body);

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });

  it('forbids roles other than CUSTOMER', async () => {
    const operator = new UserProfileModel({
      _id: new Types.ObjectId(),
      authUserId: 'auth_operator',
      role: 'OPERATOR',
      isActive: true,
    });
    const app = createTestApp(operator);

    const response = await request(app)
      .post('/api/collection-requests')
      .set('Authorization', 'Bearer token')
      .send(validCreateBody(new Types.ObjectId(), new Types.ObjectId()));

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });
});

describe('collection request reads', () => {
  it('lists only the authenticated customer requests', async () => {
    const findSpy = vi
      .spyOn(CollectionRequestModel, 'find')
      .mockReturnValue(leanChain([]) as never);
    vi.spyOn(CollectionRequestModel, 'countDocuments').mockResolvedValue(0 as never);

    const app = createTestApp(customer);
    const response = await request(app)
      .get('/api/collection-requests')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(findSpy.mock.calls[0]?.[0]).toMatchObject({ customerId: customer._id });
  });

  it('returns 404 for a request owned by another customer', async () => {
    vi.spyOn(CollectionRequestModel, 'findOne').mockReturnValue(leanChain(null) as never);

    const app = createTestApp(customer);
    const response = await request(app)
      .get(`/api/collection-requests/${String(new Types.ObjectId())}`)
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'COLLECTION_REQUEST_NOT_FOUND' } });
  });

  it('summarizes only the authenticated customer records', async () => {
    const requestAggregate = vi.spyOn(CollectionRequestModel, 'aggregate').mockResolvedValue([
      {
        totalRequests: 3,
        openRequests: 1,
        scheduledRequests: 1,
        completedRequests: 1,
        cancelledRequests: 1,
        estimatedValue: 120,
        finalValue: 100,
      },
    ] as never);
    vi.spyOn(PaymentModel, 'aggregate').mockResolvedValue([
      { paidAmount: 80, paymentCount: 2 },
    ] as never);

    const app = createTestApp(customer);
    const response = await request(app)
      .get('/api/collection-requests/summary')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      summary: {
        totalRequests: 3,
        openRequests: 1,
        estimatedValue: 120,
        paidAmount: 80,
        paymentCount: 2,
      },
    });
    expect(requestAggregate.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining([{ $match: { customerId: customer._id } }]),
    );
  });
});

describe('collection request cancellation', () => {
  function requestDocument(status: 'CANCELLED' | 'REQUESTED') {
    return new CollectionRequestModel({
      _id: new Types.ObjectId(),
      requestNumber: 'ET-261220-ABC123',
      customerId: customer._id,
      serviceAreaId: new Types.ObjectId(),
      pickupAddress: '1 Main Street',
      status,
      paymentStatus: 'UNPAID',
      items: [
        {
          categoryId: new Types.ObjectId(),
          categoryName: 'Plastic',
          unitPriceAtRequest: 10,
          estimatedWeightKg: 2,
        },
      ],
      statusHistory: [{ status, changedAt: new Date() }],
    });
  }

  it('cancels a REQUESTED request for its owner and keeps the area label', async () => {
    const cancelled = requestDocument('CANCELLED');
    const updateSpy = vi
      .spyOn(CollectionRequestModel, 'findOneAndUpdate')
      .mockReturnValue(leanChain(cancelled) as never);
    vi.spyOn(ServiceAreaModel, 'findById').mockReturnValue(
      leanChain({ name: 'Central Dhaka', code: 'DOWNTOWN' }) as never,
    );

    const app = createTestApp(customer);
    const response = await request(app)
      .post(`/api/collection-requests/${String(cancelled._id)}/cancel`)
      .set('Authorization', 'Bearer token')
      .send({ reason: 'No longer needed' });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      request: {
        status: 'CANCELLED',
        serviceArea: { name: 'Central Dhaka', code: 'DOWNTOWN' },
      },
    });
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: customer._id,
        status: { $in: ['REQUESTED', 'APPROVED', 'SCHEDULED'] },
      }),
      expect.objectContaining({ $set: expect.objectContaining({ status: 'CANCELLED' }) }),
      expect.anything(),
    );
  });

  it('blocks cancellation once collection has begun', async () => {
    vi.spyOn(CollectionRequestModel, 'findOneAndUpdate').mockReturnValue(leanChain(null) as never);
    vi.spyOn(CollectionRequestModel, 'findOne').mockReturnValue(
      leanChain({ status: 'COLLECTED' }) as never,
    );

    const app = createTestApp(customer);
    const response = await request(app)
      .post(`/api/collection-requests/${String(new Types.ObjectId())}/cancel`)
      .set('Authorization', 'Bearer token')
      .send({});

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      error: { code: 'CANCELLATION_NOT_ALLOWED', details: { status: 'COLLECTED' } },
    });
  });

  it('returns 404 when cancelling another customer request', async () => {
    vi.spyOn(CollectionRequestModel, 'findOneAndUpdate').mockReturnValue(leanChain(null) as never);
    vi.spyOn(CollectionRequestModel, 'findOne').mockReturnValue(leanChain(null) as never);

    const app = createTestApp(customer);
    const response = await request(app)
      .post(`/api/collection-requests/${String(new Types.ObjectId())}/cancel`)
      .set('Authorization', 'Bearer token')
      .send({});

    expect(response.status).toBe(404);
  });
});

describe('write rate limiting', () => {
  it('returns 429 after the per-user pickup-request budget is exhausted', async () => {
    const categoryId = new Types.ObjectId();
    const areaId = new Types.ObjectId();
    vi.spyOn(ServiceAreaModel, 'findOne').mockReturnValue(
      leanChain({ _id: areaId, name: 'Central Dhaka', code: 'DOWNTOWN' }) as never,
    );
    vi.spyOn(WasteCategoryModel, 'find').mockReturnValue(
      leanChain([{ _id: categoryId, name: 'Plastic', pricePerKg: 12.5, isActive: true }]) as never,
    );
    vi.spyOn(UserProfileModel, 'find').mockReturnValue({
      select: () => ({ lean: async () => [] }),
    } as never);
    vi.spyOn(CollectionRequestModel, 'create').mockImplementation(((
      data: Record<string, unknown>,
    ) =>
      Promise.resolve(
        new CollectionRequestModel({ ...data, _id: new Types.ObjectId() }),
      )) as never);
    vi.spyOn(NotificationModel, 'create').mockResolvedValue([] as never);

    const app = createTestApp(customer);
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 31; attempt += 1) {
      const response = await request(app)
        .post('/api/collection-requests')
        .set('Authorization', 'Bearer token')
        .send(validCreateBody(categoryId, areaId));
      statuses.push(response.status);
    }

    expect(statuses.slice(0, 30).every((status) => status === 201)).toBe(true);
    expect(statuses[30]).toBe(429);
  });
});

describe('payment history', () => {
  it('lists only the authenticated customer payments', async () => {
    const findSpy = vi.spyOn(PaymentModel, 'find').mockReturnValue(leanChain([]) as never);
    vi.spyOn(PaymentModel, 'countDocuments').mockResolvedValue(0 as never);

    const app = createTestApp(customer);
    const response = await request(app)
      .get('/api/payments')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ payments: [], pagination: { total: 0 } });
    expect(findSpy.mock.calls[0]?.[0]).toMatchObject({ customerId: customer._id });
  });

  it('returns 404 for another customer payment', async () => {
    vi.spyOn(PaymentModel, 'findOne').mockReturnValue(leanChain(null) as never);

    const app = createTestApp(customer);
    const response = await request(app)
      .get(`/api/payments/${String(new Types.ObjectId())}`)
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'PAYMENT_NOT_FOUND' } });
  });
});
