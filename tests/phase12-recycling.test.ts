import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { Auth } from '../src/auth/better-auth.js';
import { CollectionRequestModel } from '../src/models/collection-request.js';
import { NotificationModel } from '../src/models/notification.js';
import { RecyclingCenterModel } from '../src/models/recycling-center.js';
import { ServiceAreaModel } from '../src/models/service-area.js';
import { UserProfileModel, type UserProfileDocument } from '../src/models/user-profile.js';
import { WasteCategoryModel } from '../src/models/waste-category.js';
import { createLogger } from '../src/utils/logger.js';
import { normalizeBangladeshPhone } from '../src/utils/validation.js';

const FRONTEND_ORIGIN = 'http://localhost:3000';

const operator = new UserProfileModel({
  _id: new Types.ObjectId(),
  authUserId: 'auth_operator_p12',
  role: 'OPERATOR',
  isActive: true,
});

const customer = new UserProfileModel({
  _id: new Types.ObjectId(),
  authUserId: 'auth_customer_p12',
  role: 'CUSTOMER',
  isActive: true,
});

const admin = new UserProfileModel({
  _id: new Types.ObjectId(),
  authUserId: 'auth_admin_p12',
  role: 'ADMIN',
  isActive: true,
});

function createTestApp(user: UserProfileDocument) {
  vi.spyOn(UserProfileModel, 'findOne').mockReturnValue(user as never);

  return createApp({
    frontendOrigin: FRONTEND_ORIGIN,
    logger: createLogger('silent'),
    authIntegration: {
      auth: {} as Auth,
      verifyToken: async () => ({
        sub: user.authUserId,
        name: 'Phase 12 User',
        email: 'p12@ecotrash.example',
      }),
    },
  });
}

function makePaidRequest(overrides: Record<string, unknown> = {}) {
  const catA = new Types.ObjectId();
  const catB = new Types.ObjectId();
  return new CollectionRequestModel({
    _id: new Types.ObjectId(),
    requestNumber: 'REQ-2026-0012',
    customerId: customer._id,
    operatorId: operator._id,
    serviceAreaId: new Types.ObjectId(),
    pickupAddress: 'House 20, Road 7, Banani, Dhaka',
    status: 'PAID',
    paymentStatus: 'PAID',
    estimatedTotal: 200,
    finalAmount: 250,
    currency: 'BDT',
    collectedAt: new Date(),
    items: [
      {
        categoryId: catA,
        categoryName: 'Plastic',
        unitPriceAtRequest: 25,
        estimatedWeightKg: 4,
        actualWeightKg: 5,
        processingStatus: 'PENDING',
      },
      {
        categoryId: catB,
        categoryName: 'Paper',
        unitPriceAtRequest: 25,
        estimatedWeightKg: 4,
        actualWeightKg: 5,
        processingStatus: 'PENDING',
      },
    ],
    statusHistory: [{ status: 'PAID', changedAt: new Date() }],
    ...overrides,
  });
}

function leanChain<T>(result: T) {
  const chain = {
    select: () => chain,
    sort: () => chain,
    skip: () => chain,
    limit: () => chain,
    lean: async () => result,
  };
  return chain;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Phase 12: Recycling workflow, completion gates, and summaries', () => {
  it('rejects recycling updates and completion on unpaid requests', async () => {
    const unpaid = makePaidRequest({ status: 'AWAITING_PAYMENT', paymentStatus: 'UNPAID' });
    vi.spyOn(CollectionRequestModel, 'findOne').mockResolvedValue(unpaid as never);

    const app = createTestApp(operator);

    const recycleRes = await request(app)
      .patch(`/api/operator/collection-requests/${unpaid._id}/recycling`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          {
            categoryId: String(unpaid.items[0]!.categoryId),
            recyclableWeightKg: 3,
            nonRecyclableWeightKg: 2,
            processingStatus: 'PROCESSED',
          },
        ],
      });

    expect(recycleRes.status).toBe(409);
    expect(recycleRes.body.error.code).toBe('PAYMENT_REQUIRED');

    const completeRes = await request(app)
      .post(`/api/operator/collection-requests/${unpaid._id}/complete`)
      .set('Authorization', 'Bearer token')
      .send({});

    expect(completeRes.status).toBe(409);
    expect(completeRes.body.error.code).toBe('PAYMENT_REQUIRED');
  });

  it('enforces non-negative weights, exact split precision, and valid processingStatus', async () => {
    const paid = makePaidRequest();
    vi.spyOn(CollectionRequestModel, 'findOne').mockResolvedValue(paid as never);

    const app = createTestApp(operator);

    const invalidStatusRes = await request(app)
      .patch(`/api/operator/collection-requests/${paid._id}/recycling`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          {
            categoryId: String(paid.items[0]!.categoryId),
            recyclableWeightKg: 3,
            nonRecyclableWeightKg: 2,
            processingStatus: 'DONE',
          },
        ],
      });
    expect(invalidStatusRes.status).toBe(400);

    const mismatchRes = await request(app)
      .patch(`/api/operator/collection-requests/${paid._id}/recycling`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          {
            categoryId: String(paid.items[0]!.categoryId),
            recyclableWeightKg: 3.5,
            nonRecyclableWeightKg: 1.0,
            processingStatus: 'PROCESSED',
          },
        ],
      });
    expect(mismatchRes.status).toBe(400);
    expect(mismatchRes.body.error.code).toBe('WEIGHT_SPLIT_MISMATCH');
  });

  it('rejects duplicate, foreign, negative and over-actual recycling quantities', async () => {
    const paid = makePaidRequest();
    vi.spyOn(CollectionRequestModel, 'findOne').mockResolvedValue(paid as never);

    const app = createTestApp(operator);
    const [first, second] = paid.items;

    const duplicate = await request(app)
      .patch(`/api/operator/collection-requests/${paid._id}/recycling`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          {
            categoryId: String(first!.categoryId),
            recyclableWeightKg: 3,
            nonRecyclableWeightKg: 2,
            processingStatus: 'PROCESSED',
          },
          {
            categoryId: String(first!.categoryId),
            recyclableWeightKg: 1,
            nonRecyclableWeightKg: 0,
            processingStatus: 'PROCESSED',
          },
        ],
      });
    expect(duplicate.status).toBe(400);

    const foreign = await request(app)
      .patch(`/api/operator/collection-requests/${paid._id}/recycling`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          {
            categoryId: String(new Types.ObjectId()),
            recyclableWeightKg: 3,
            nonRecyclableWeightKg: 2,
            processingStatus: 'PROCESSED',
          },
        ],
      });
    expect(foreign.status).toBe(400);
    expect(foreign.body.error.code).toBe('ITEM_MISMATCH');

    const negative = await request(app)
      .patch(`/api/operator/collection-requests/${paid._id}/recycling`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          {
            categoryId: String(first!.categoryId),
            recyclableWeightKg: -1,
            nonRecyclableWeightKg: 6,
            processingStatus: 'PROCESSED',
          },
        ],
      });
    expect(negative.status).toBe(400);

    const overActual = await request(app)
      .patch(`/api/operator/collection-requests/${paid._id}/recycling`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          {
            categoryId: String(first!.categoryId),
            recyclableWeightKg: 4,
            nonRecyclableWeightKg: 2, // 6 kg > 5 kg actually collected
            processingStatus: 'PROCESSED',
          },
        ],
      });
    expect(overActual.status).toBe(400);
    expect(overActual.body.error.code).toBe('WEIGHT_SPLIT_MISMATCH');

    const inconsistentActual = await request(app)
      .patch(`/api/operator/collection-requests/${paid._id}/recycling`)
      .set('Authorization', 'Bearer token')
      .send({
        items: [
          {
            categoryId: String(second!.categoryId),
            actualWeightKg: 7, // stored actual weight is 5
            recyclableWeightKg: 5,
            nonRecyclableWeightKg: 2,
            processingStatus: 'PROCESSED',
          },
        ],
      });
    expect(inconsistentActual.status).toBe(400);
    expect(inconsistentActual.body.error.code).toBe('WEIGHT_SPLIT_MISMATCH');
  });

  it('rejects newly selecting an inactive recycling center', async () => {
    const paid = makePaidRequest();
    const inactiveCenterId = new Types.ObjectId();

    vi.spyOn(CollectionRequestModel, 'findOne').mockResolvedValue(paid as never);
    vi.spyOn(RecyclingCenterModel, 'find').mockReturnValue(
      leanChain([{ _id: inactiveCenterId, isActive: false }]) as never,
    );

    const app = createTestApp(operator);

    const res = await request(app)
      .patch(`/api/operator/collection-requests/${paid._id}/recycling`)
      .set('Authorization', 'Bearer token')
      .send({
        recyclingCenterId: String(inactiveCenterId),
        items: [
          {
            categoryId: String(paid.items[0]!.categoryId),
            recyclableWeightKg: 4,
            nonRecyclableWeightKg: 1,
            processingStatus: 'PROCESSED',
          },
        ],
      });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INACTIVE_RECYCLING_CENTER');
  });

  it('blocks completion until every item is PROCESSED, then completes and notifies customer', async () => {
    const paid = makePaidRequest();
    const activeCenterId = new Types.ObjectId();

    vi.spyOn(CollectionRequestModel, 'findOne').mockResolvedValue(paid as never);
    vi.spyOn(RecyclingCenterModel, 'find').mockReturnValue(
      leanChain([{ _id: activeCenterId, name: 'Dhaka MRF', code: 'MRF-1', isActive: true }]) as never,
    );
    vi.spyOn(ServiceAreaModel, 'find').mockReturnValue(leanChain([]) as never);

    const app = createTestApp(operator);

    // Still has PENDING items -> completion blocked
    const blockedRes = await request(app)
      .post(`/api/operator/collection-requests/${paid._id}/complete`)
      .set('Authorization', 'Bearer token')
      .send({});
    expect(blockedRes.status).toBe(409);
    expect(blockedRes.body.error.code).toBe('ITEMS_NOT_PROCESSED');

    // Mark both items PROCESSED with valid 3-decimal split
    paid.items[0]!.recyclableWeightKg = 3.125;
    paid.items[0]!.nonRecyclableWeightKg = 1.875;
    paid.items[0]!.processingStatus = 'PROCESSED';
    paid.items[0]!.recyclingCenterId = activeCenterId;
    paid.items[1]!.recyclableWeightKg = 4;
    paid.items[1]!.nonRecyclableWeightKg = 1;
    paid.items[1]!.processingStatus = 'PROCESSED';
    paid.items[1]!.recyclingCenterId = activeCenterId;
    paid.recyclingCenterId = activeCenterId;

    vi.spyOn(CollectionRequestModel, 'findOneAndUpdate').mockImplementation(((
      _filter: unknown,
      update: Record<string, unknown>,
    ) => {
      const setFields = (update['$set'] ?? {}) as Record<string, unknown>;
      if (setFields['status'] === 'COMPLETED') {
        paid.status = 'COMPLETED';
        paid.statusHistory.push({ status: 'COMPLETED', changedAt: new Date() });
      }
      return { lean: async () => paid };
    }) as never);

    const notifySpy = vi
      .spyOn(NotificationModel, 'create')
      .mockResolvedValue({} as never);

    const recycleRes = await request(app)
      .patch(`/api/operator/collection-requests/${paid._id}/recycling`)
      .set('Authorization', 'Bearer token')
      .send({
        recyclingCenterId: String(activeCenterId),
        items: [
          {
            categoryId: String(paid.items[0]!.categoryId),
            recyclableWeightKg: 3.125,
            nonRecyclableWeightKg: 1.875,
            processingNotes: 'Baled cleanly',
            processingStatus: 'PROCESSED',
          },
          {
            categoryId: String(paid.items[1]!.categoryId),
            recyclableWeightKg: 4,
            nonRecyclableWeightKg: 1,
            processingStatus: 'PROCESSED',
          },
        ],
      });
    expect(recycleRes.status).toBe(200);
    expect(recycleRes.body.request.recyclingSummary).toMatchObject({
      recyclableWeightKg: 7.125,
      nonRecyclableWeightKg: 2.875,
      processedCount: 2,
      totalCount: 2,
    });

    const completeRes = await request(app)
      .post(`/api/operator/collection-requests/${paid._id}/complete`)
      .set('Authorization', 'Bearer token')
      .send({});

    expect(completeRes.status).toBe(200);
    expect(completeRes.body.request.status).toBe('COMPLETED');
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy.mock.calls[0]?.[0]).toMatchObject({
      userId: customer._id,
      type: 'REQUEST_COMPLETED',
    });

    // Customer and Admin both receive recyclingSummary
    vi.spyOn(ServiceAreaModel, 'findById').mockReturnValue(leanChain(null) as never);
    vi.spyOn(RecyclingCenterModel, 'findById').mockReturnValue(
      leanChain({ _id: activeCenterId, name: 'Dhaka MRF', code: 'MRF-1' }) as never,
    );

    const customerApp = createTestApp(customer);
    vi.spyOn(CollectionRequestModel, 'findOne').mockReturnValue(leanChain(paid) as never);
    const custRes = await request(customerApp)
      .get(`/api/collection-requests/${paid._id}`)
      .set('Authorization', 'Bearer token');
    expect(custRes.status).toBe(200);
    expect(custRes.body.request.recyclingSummary).toMatchObject({
      recyclableWeightKg: 7.125,
      nonRecyclableWeightKg: 2.875,
      processedCount: 2,
      totalCount: 2,
    });

    const adminApp = createTestApp(admin);
    vi.spyOn(CollectionRequestModel, 'findById').mockReturnValue(leanChain(paid) as never);
    vi.spyOn(UserProfileModel, 'findById').mockResolvedValue(operator as never);
    const adminRes = await request(adminApp)
      .get(`/api/admin/collection-requests/${paid._id}`)
      .set('Authorization', 'Bearer token');
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.request.recyclingSummary).toMatchObject({
      recyclableWeightKg: 7.125,
      nonRecyclableWeightKg: 2.875,
      processedCount: 2,
      totalCount: 2,
    });
  });
});

describe('Bangladesh phone number normalization', () => {
  it('normalizes 01... and 880... numbers to +8801XXXXXXXXX while keeping empty optional', () => {
    expect(normalizeBangladeshPhone('01533333333')).toBe('+8801533333333');
    expect(normalizeBangladeshPhone('01711-223344')).toBe('+8801711223344');
    expect(normalizeBangladeshPhone('8801812345678')).toBe('+8801812345678');
    expect(normalizeBangladeshPhone('+8801912345678')).toBe('+8801912345678');
    expect(normalizeBangladeshPhone('   ')).toBe('');
  });

  it('normalizes local 01... contactPhone when creating a collection request', async () => {
    const areaId = new Types.ObjectId();
    const categoryId = new Types.ObjectId();

    vi.spyOn(ServiceAreaModel, 'findOne').mockReturnValue(
      leanChain({ _id: areaId, name: 'Dhanmondi', code: 'DMD', isActive: true }) as never,
    );
    vi.spyOn(ServiceAreaModel, 'find').mockReturnValue(
      leanChain([{ _id: areaId, name: 'Dhanmondi', code: 'DMD', isActive: true }]) as never,
    );
    vi.spyOn(WasteCategoryModel, 'find').mockReturnValue(
      leanChain([{ _id: categoryId, name: 'Plastic', pricePerKg: 20, isActive: true }]) as never,
    );
    vi.spyOn(RecyclingCenterModel, 'find').mockReturnValue(leanChain([]) as never);
    vi.spyOn(UserProfileModel, 'find').mockReturnValue({
      select: () => ({ lean: async () => [] }),
    } as never);

    let savedPhone: string | undefined;
    vi.spyOn(CollectionRequestModel, 'create').mockImplementation((async (
      doc: Record<string, unknown>,
    ) => {
      savedPhone = doc['contactPhone'] as string | undefined;
      return new CollectionRequestModel({
        ...doc,
        _id: new Types.ObjectId(),
      });
    }) as never);
    vi.spyOn(NotificationModel, 'create').mockResolvedValue([] as never);

    const app = createTestApp(customer);
    const futureDate = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);

    const res = await request(app)
      .post('/api/collection-requests')
      .set('Authorization', 'Bearer token')
      .send({
        items: [{ categoryId: String(categoryId), estimatedWeightKg: 2 }],
        serviceAreaId: String(areaId),
        pickupAddress: 'House 12, Road 5, Dhanmondi, Dhaka',
        contactPhone: '01533333333',
        preferredDate: futureDate,
        preferredTimeSlot: '09:00-12:00',
      });

    expect(res.status).toBe(201);
    expect(savedPhone).toBe('+8801533333333');
    expect(res.body.request.contactPhone).toBe('+8801533333333');
  });
});
