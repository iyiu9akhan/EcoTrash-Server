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

const operator = new UserProfileModel({
  _id: new Types.ObjectId(),
  authUserId: 'auth_operator_phase10',
  role: 'OPERATOR',
  isActive: true,
  phone: '+8801700000010',
});

const admin = new UserProfileModel({
  _id: new Types.ObjectId(),
  authUserId: 'auth_admin_phase10',
  role: 'ADMIN',
  isActive: true,
});

const customer = new UserProfileModel({
  _id: new Types.ObjectId(),
  authUserId: 'auth_customer_phase10',
  role: 'CUSTOMER',
  isActive: true,
});

const plasticId = new Types.ObjectId();
const paperId = new Types.ObjectId();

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

function requestDocument(
  overrides: Partial<{
    status: 'REQUESTED' | 'APPROVED' | 'SCHEDULED' | 'COLLECTED' | 'AWAITING_PAYMENT';
    operatorId: Types.ObjectId;
    scheduledAt: Date;
  }> = {},
) {
  return new CollectionRequestModel({
    _id: new Types.ObjectId(),
    requestNumber: 'ET-261220-P10AAA',
    customerId: customer._id,
    customerSnapshot: {
      profileId: customer._id,
      authUserId: customer.authUserId,
      name: 'Phase Ten Customer',
      email: 'customer@ecotrash.example',
      phone: '+8801700000011',
    },
    serviceAreaId: new Types.ObjectId(),
    pickupAddress: 'House 12, Road 5, Dhanmondi, Dhaka 1205',
    status: overrides.status ?? 'APPROVED',
    paymentStatus: 'UNPAID',
    items: [
      {
        categoryId: plasticId,
        categoryName: 'Plastic',
        unitPriceAtRequest: 10,
        estimatedWeightKg: 2,
      },
      {
        categoryId: paperId,
        categoryName: 'Paper & Cardboard',
        unitPriceAtRequest: 2.5,
        estimatedWeightKg: 1,
      },
    ],
    estimatedTotal: 22.5,
    currency: 'BDT',
    operatorId: overrides.operatorId ?? operator._id,
    statusHistory: [{ status: overrides.status ?? 'APPROVED', changedAt: new Date() }],
    ...(overrides.scheduledAt ? { scheduledAt: overrides.scheduledAt } : {}),
  });
}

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

function mockSerializationLookups(areaId: Types.ObjectId) {
  vi.spyOn(ServiceAreaModel, 'find').mockReturnValue(
    leanChain([{ _id: areaId, name: 'Central Dhaka', code: 'DOWNTOWN' }]) as never,
  );
  vi.spyOn(NotificationModel, 'create').mockResolvedValue([] as never);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('operator authorization and ownership', () => {
  it('forbids a CUSTOMER from every operator endpoint', async () => {
    const app = createTestApp(customer);
    const requestId = String(new Types.ObjectId());

    const queue = await request(app)
      .get('/api/operator/collection-requests')
      .set('Authorization', 'Bearer token');
    const summary = await request(app)
      .get('/api/operator/collection-requests/summary')
      .set('Authorization', 'Bearer token');
    const schedule = await request(app)
      .post(`/api/operator/collection-requests/${requestId}/schedule`)
      .set('Authorization', 'Bearer token')
      .send({ scheduledDate: dhakaDateAfter(1), scheduledTime: '09:00' });

    for (const response of [queue, summary, schedule]) {
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ error: { code: 'FORBIDDEN' } });
    }
  });

  it('scopes the assigned-request queue to the authenticated operator', async () => {
    const findSpy = vi
      .spyOn(CollectionRequestModel, 'find')
      .mockReturnValue(leanChain([]) as never);
    vi.spyOn(CollectionRequestModel, 'countDocuments').mockResolvedValue(0 as never);

    const app = createTestApp(operator);
    const response = await request(app)
      .get('/api/operator/collection-requests?status=SCHEDULED')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ requests: [], pagination: { total: 0 } });
    expect(findSpy.mock.calls[0]?.[0]).toMatchObject({
      operatorId: operator._id,
      status: 'SCHEDULED',
    });
  });

  it('returns 404 instead of revealing another operator request', async () => {
    const findSpy = vi
      .spyOn(CollectionRequestModel, 'findOne')
      .mockReturnValue(leanChain(null) as never);

    const app = createTestApp(operator);
    const requestId = String(new Types.ObjectId());
    const response = await request(app)
      .get(`/api/operator/collection-requests/${requestId}`)
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'COLLECTION_REQUEST_NOT_FOUND' } });
    expect(findSpy.mock.calls[0]?.[0]).toMatchObject({
      _id: new Types.ObjectId(requestId),
      operatorId: operator._id,
    });
  });
});

describe('operator schedule confirmation', () => {
  it('schedules an APPROVED assigned request and appends the timeline', async () => {
    const scheduledDate = dhakaDateAfter(2);
    const scheduledAt = new Date(`${scheduledDate}T09:30:00+06:00`);
    const scheduled = requestDocument({ status: 'SCHEDULED', scheduledAt });
    const updateSpy = vi
      .spyOn(CollectionRequestModel, 'findOneAndUpdate')
      .mockReturnValue(leanChain(scheduled) as never);
    mockSerializationLookups(scheduled.serviceAreaId);

    const app = createTestApp(operator);
    const response = await request(app)
      .post(`/api/operator/collection-requests/${String(scheduled._id)}/schedule`)
      .set('Authorization', 'Bearer token')
      .send({ scheduledDate, scheduledTime: '09:30' });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      request: { status: 'SCHEDULED', serviceArea: { name: 'Central Dhaka' } },
    });
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: scheduled._id,
        operatorId: operator._id,
        status: 'APPROVED',
      }),
      expect.objectContaining({
        $set: expect.objectContaining({ status: 'SCHEDULED', scheduledAt }),
        $push: expect.objectContaining({
          statusHistory: expect.objectContaining({ status: 'SCHEDULED' }),
        }),
      }),
      expect.anything(),
    );
    expect(NotificationModel.create).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid lifecycle state', async () => {
    vi.spyOn(CollectionRequestModel, 'findOneAndUpdate').mockReturnValue(
      leanChain(null) as never,
    );
    vi.spyOn(CollectionRequestModel, 'findOne').mockReturnValue(
      leanChain({ status: 'COLLECTED' }) as never,
    );

    const app = createTestApp(operator);
    const response = await request(app)
      .post(`/api/operator/collection-requests/${String(new Types.ObjectId())}/schedule`)
      .set('Authorization', 'Bearer token')
      .send({ scheduledDate: dhakaDateAfter(1), scheduledTime: '09:00' });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      error: { code: 'INVALID_REQUEST_STATUS', details: { status: 'COLLECTED' } },
    });
  });

  it('rejects a schedule in the past before touching the request', async () => {
    const updateSpy = vi.spyOn(CollectionRequestModel, 'findOneAndUpdate');

    const app = createTestApp(operator);
    const response = await request(app)
      .post(`/api/operator/collection-requests/${String(new Types.ObjectId())}/schedule`)
      .set('Authorization', 'Bearer token')
      .send({ scheduledDate: '2020-01-01', scheduledTime: '09:00' });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    expect(updateSpy).not.toHaveBeenCalled();
  });
});

describe('operator collection capture', () => {
  it('records actual weights and moves to COLLECTED without a fee yet', async () => {
    const assigned = requestDocument({
      status: 'SCHEDULED',
      // A planned slot in the future must not block capturing an early arrival.
      scheduledAt: new Date(Date.now() + 86_400_000),
    });
    vi.spyOn(CollectionRequestModel, 'findOne').mockResolvedValue(assigned as never);
    const updateSpy = vi
      .spyOn(CollectionRequestModel, 'findOneAndUpdate')
      .mockReturnValue(
        leanChain(
          requestDocument({ status: 'COLLECTED' }),
        ) as never,
      );
    mockSerializationLookups(assigned.serviceAreaId);

    const app = createTestApp(operator);
    const response = await request(app)
      .post(`/api/operator/collection-requests/${String(assigned._id)}/collect`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          { categoryId: String(plasticId), actualWeightKg: 3 },
          { categoryId: String(paperId), actualWeightKg: 6 },
        ],
        collectionNotes: 'Weighed on site with the customer present.',
      });

    expect(response.status).toBe(200);
    const [filter, update, options] = updateSpy.mock.calls[0] as unknown as [
      Record<string, unknown>,
      Record<string, Record<string, unknown>>,
      { arrayFilters?: Record<string, unknown>[] },
    ];

    expect(filter).toMatchObject({
      _id: assigned._id,
      operatorId: operator._id,
      status: { $in: ['APPROVED', 'SCHEDULED'] },
    });
    // Capture only records weights; the fee is confirmed in a separate step.
    expect(update['$set']).toMatchObject({
      status: 'COLLECTED',
      collectionNotes: 'Weighed on site with the customer present.',
      [String.raw`items.$[item0].actualWeightKg`]: 3,
      [String.raw`items.$[item1].actualWeightKg`]: 6,
    });
    expect(update['$set']).not.toHaveProperty('finalAmount');
    expect(JSON.stringify(update)).not.toContain('unitPriceAtRequest');
    const history = update['$push']?.['statusHistory'] as { status: string };
    expect(history.status).toBe('COLLECTED');
    expect(options.arrayFilters).toEqual([
      { 'item0.categoryId': plasticId },
      { 'item1.categoryId': paperId },
    ]);
    expect(NotificationModel.create).toHaveBeenCalledTimes(1);
  });

  it('confirming the final amount computes it server-side and moves to AWAITING_PAYMENT', async () => {
    const collected = requestDocument({ status: 'COLLECTED' });
    collected.items[0]!.actualWeightKg = 3;
    collected.items[1]!.actualWeightKg = 6;
    vi.spyOn(CollectionRequestModel, 'findOne').mockResolvedValue(collected as never);
    const updateSpy = vi
      .spyOn(CollectionRequestModel, 'findOneAndUpdate')
      .mockReturnValue(
        leanChain(requestDocument({ status: 'AWAITING_PAYMENT' })) as never,
      );
    mockSerializationLookups(collected.serviceAreaId);

    const app = createTestApp(operator);
    const response = await request(app)
      .post(`/api/operator/collection-requests/${String(collected._id)}/confirm-final-amount`)
      .set('Authorization', 'Bearer token')
      .send({});

    expect(response.status).toBe(200);
    const [filter, update] = updateSpy.mock.calls[0] as unknown as [
      Record<string, unknown>,
      Record<string, Record<string, unknown>>,
    ];
    expect(filter).toMatchObject({
      _id: collected._id,
      operatorId: operator._id,
      status: 'COLLECTED',
    });
    // 3 kg * 10 BDT + 6 kg * 2.5 BDT = 45 BDT, computed from saved snapshots.
    expect(update['$set']).toMatchObject({ status: 'AWAITING_PAYMENT', finalAmount: 45 });
  });

  it('rejects operator-supplied prices or a final fee', async () => {
    const assigned = requestDocument({ status: 'APPROVED' });
    vi.spyOn(CollectionRequestModel, 'findOne').mockResolvedValue(assigned as never);
    const updateSpy = vi.spyOn(CollectionRequestModel, 'findOneAndUpdate');

    const app = createTestApp(operator);
    const response = await request(app)
      .post(`/api/operator/collection-requests/${String(assigned._id)}/collect`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          { categoryId: String(plasticId), actualWeightKg: 1, unitPriceAtRequest: 999 },
          { categoryId: String(paperId), actualWeightKg: 1 },
        ],
        finalAmount: 999,
      });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('requires exactly one positive weight per requested material', async () => {
    const assigned = requestDocument({ status: 'APPROVED' });
    vi.spyOn(CollectionRequestModel, 'findOne').mockResolvedValue(assigned as never);

    const app = createTestApp(operator);
    const missing = await request(app)
      .post(`/api/operator/collection-requests/${String(assigned._id)}/collect`)
      .set('Authorization', 'Bearer token')
      .send({ items: [{ categoryId: String(plasticId), actualWeightKg: 1 }] });
    const unknown = await request(app)
      .post(`/api/operator/collection-requests/${String(assigned._id)}/collect`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          { categoryId: String(plasticId), actualWeightKg: 1 },
          { categoryId: String(new Types.ObjectId()), actualWeightKg: 1 },
        ],
      });
    const duplicate = await request(app)
      .post(`/api/operator/collection-requests/${String(assigned._id)}/collect`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          { categoryId: String(plasticId), actualWeightKg: 1 },
          { categoryId: String(plasticId), actualWeightKg: 2 },
        ],
      });
    const zero = await request(app)
      .post(`/api/operator/collection-requests/${String(assigned._id)}/collect`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          { categoryId: String(plasticId), actualWeightKg: 0 },
          { categoryId: String(paperId), actualWeightKg: 1 },
        ],
      });

    expect(missing.status).toBe(400);
    expect(missing.body).toMatchObject({ error: { code: 'ITEM_MISMATCH' } });
    expect(unknown.status).toBe(400);
    expect(unknown.body).toMatchObject({ error: { code: 'ITEM_MISMATCH' } });
    expect(duplicate.status).toBe(400);
    expect(duplicate.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    expect(zero.status).toBe(400);
    expect(zero.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });

  it('blocks a weight far above the estimate until an ADMIN approves an override', async () => {
    const assigned = requestDocument({ status: 'APPROVED' });
    const findOne = vi
      .spyOn(CollectionRequestModel, 'findOne')
      .mockResolvedValue(assigned as never);
    const updateSpy = vi.spyOn(CollectionRequestModel, 'findOneAndUpdate');

    const app = createTestApp(operator);
    const blocked = await request(app)
      .post(`/api/operator/collection-requests/${String(assigned._id)}/collect`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          { categoryId: String(plasticId), actualWeightKg: 100 },
          { categoryId: String(paperId), actualWeightKg: 1 },
        ],
      });

    expect(blocked.status).toBe(422);
    expect(blocked.body).toMatchObject({
      error: {
        code: 'WEIGHT_OUT_OF_BOUNDS',
        details: { categoryId: String(plasticId), estimatedWeightKg: 2 },
      },
    });
    expect(updateSpy).not.toHaveBeenCalled();

    // The same capture is allowed once an administrator approved the override.
    assigned.weightOverride = {
      approvedBy: admin._id,
      approvedAt: new Date(),
      reason: 'Bulky item verified by an administrator',
    };
    findOne.mockResolvedValue(assigned as never);
    updateSpy.mockReturnValue(
      leanChain(requestDocument({ status: 'AWAITING_PAYMENT' })) as never,
    );
    mockSerializationLookups(assigned.serviceAreaId);

    const allowed = await request(app)
      .post(`/api/operator/collection-requests/${String(assigned._id)}/collect`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          { categoryId: String(plasticId), actualWeightKg: 100 },
          { categoryId: String(paperId), actualWeightKg: 1 },
        ],
      });

    expect(allowed.status).toBe(200);
  });

  it('returns 404 for a request assigned to another operator and 409 for a wrong state', async () => {
    const requested = requestDocument({ status: 'REQUESTED' });
    const findOne = vi
      .spyOn(CollectionRequestModel, 'findOne')
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce(requested as never);
    const app = createTestApp(operator);

    const notOwner = await request(app)
      .post(`/api/operator/collection-requests/${String(new Types.ObjectId())}/collect`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          { categoryId: String(plasticId), actualWeightKg: 1 },
          { categoryId: String(paperId), actualWeightKg: 1 },
        ],
      });

    const wrongState = await request(app)
      .post(`/api/operator/collection-requests/${String(requested._id)}/collect`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          { categoryId: String(plasticId), actualWeightKg: 1 },
          { categoryId: String(paperId), actualWeightKg: 1 },
        ],
      });

    expect(notOwner.status).toBe(404);
    expect(notOwner.body).toMatchObject({
      error: { code: 'COLLECTION_REQUEST_NOT_FOUND' },
    });
    expect(wrongState.status).toBe(409);
    expect(wrongState.body).toMatchObject({
      error: { code: 'INVALID_REQUEST_STATUS', details: { status: 'REQUESTED' } },
    });
    expect(findOne).toHaveBeenCalledTimes(2);
  });
});

describe('operator summary', () => {
  it('summarizes only the authenticated operator records', async () => {
    const aggregate = vi.spyOn(CollectionRequestModel, 'aggregate').mockResolvedValue([
      {
        totalAssigned: 4,
        approved: 1,
        scheduled: 1,
        awaitingPayment: 1,
        completed: 1,
        activeRequests: 3,
        finalValue: 120,
        awaitingPaymentValue: 45,
        estimatedValue: 200,
      },
    ] as never);

    const app = createTestApp(operator);
    const response = await request(app)
      .get('/api/operator/collection-requests/summary')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      summary: { totalAssigned: 4, awaitingPayment: 1, awaitingPaymentValue: 45 },
    });
    expect(aggregate.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining([{ $match: { operatorId: operator._id } }]),
    );
  });

  it('lets an ADMIN read the operator queue without an ownership filter', async () => {
    const findSpy = vi
      .spyOn(CollectionRequestModel, 'find')
      .mockReturnValue(leanChain([]) as never);
    vi.spyOn(CollectionRequestModel, 'countDocuments').mockResolvedValue(0 as never);

    const app = createTestApp(admin);
    const response = await request(app)
      .get('/api/operator/collection-requests')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(findSpy.mock.calls[0]?.[0]).toEqual({});
  });
});
