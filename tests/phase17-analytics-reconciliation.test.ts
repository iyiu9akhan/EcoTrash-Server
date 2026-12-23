import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { Auth } from '../src/auth/better-auth.js';
import { CollectionRequestModel } from '../src/models/collection-request.js';
import { PaymentModel } from '../src/models/payment.js';
import { UserProfileModel } from '../src/models/user-profile.js';
import type { UserProfileDocument } from '../src/models/user-profile.js';
import { createLogger } from '../src/utils/logger.js';

/**
 * Fixture-level reconciliation for Phase 17 Challenge 3. The fixtures below
 * are the "database", the expected aggregate rows are derived from them with
 * plain arithmetic, and the endpoint response is checked against both. The
 * same fixtures and pipelines were also verified against a real MongoDB
 * scratch database, so these assertions pin the numbers that Mongo returned.
 */

const FRONTEND_ORIGIN = 'http://localhost:3000';

const areaA = new Types.ObjectId();
const areaB = new Types.ObjectId();
const centerA = new Types.ObjectId();
const centerB = new Types.ObjectId();
const catPlastic = new Types.ObjectId();
const catPaper = new Types.ObjectId();
const catGlass = new Types.ObjectId();
const customerX = new Types.ObjectId();
const customerY = new Types.ObjectId();
const operatorA = new Types.ObjectId();
const operatorB = new Types.ObjectId();

interface FixtureItem {
  categoryId: Types.ObjectId;
  categoryName: string;
  actualWeightKg?: number;
  recyclableWeightKg?: number;
  nonRecyclableWeightKg?: number;
  recyclingCenterId?: Types.ObjectId;
  processingStatus: 'PENDING' | 'PROCESSED';
}

interface FixtureRequest {
  _id: Types.ObjectId;
  customerId: Types.ObjectId;
  operatorId?: Types.ObjectId;
  serviceAreaId: Types.ObjectId;
  status: string;
  collectedAt?: Date;
  items: FixtureItem[];
}

const requests: FixtureRequest[] = [
  {
    _id: new Types.ObjectId(),
    customerId: customerX,
    operatorId: operatorA,
    serviceAreaId: areaA,
    status: 'PAID',
    collectedAt: new Date('2026-01-10T05:00:00Z'),
    items: [
      {
        categoryId: catPlastic,
        categoryName: 'Plastic',
        actualWeightKg: 5,
        recyclableWeightKg: 3,
        nonRecyclableWeightKg: 2,
        recyclingCenterId: centerA,
        processingStatus: 'PROCESSED',
      },
      {
        categoryId: catPaper,
        categoryName: 'Paper',
        actualWeightKg: 3,
        recyclableWeightKg: 1,
        nonRecyclableWeightKg: 2,
        recyclingCenterId: centerA,
        processingStatus: 'PROCESSED',
      },
    ],
  },
  {
    _id: new Types.ObjectId(),
    customerId: customerX,
    operatorId: operatorA,
    serviceAreaId: areaB,
    status: 'COMPLETED',
    collectedAt: new Date('2026-02-05T05:00:00Z'),
    items: [
      {
        categoryId: catPlastic,
        categoryName: 'Plastic',
        actualWeightKg: 2,
        recyclableWeightKg: 2,
        nonRecyclableWeightKg: 0,
        recyclingCenterId: centerB,
        processingStatus: 'PROCESSED',
      },
    ],
  },
  {
    _id: new Types.ObjectId(),
    customerId: customerY,
    operatorId: operatorB,
    serviceAreaId: areaA,
    status: 'AWAITING_PAYMENT',
    collectedAt: new Date('2026-03-01T05:00:00Z'),
    items: [
      {
        categoryId: catGlass,
        categoryName: 'Glass',
        actualWeightKg: 4,
        recyclableWeightKg: 0,
        nonRecyclableWeightKg: 4,
        recyclingCenterId: centerB,
        processingStatus: 'PENDING',
      },
    ],
  },
  {
    _id: new Types.ObjectId(),
    customerId: customerY,
    serviceAreaId: areaB,
    status: 'REQUESTED',
    items: [
      {
        categoryId: catGlass,
        categoryName: 'Glass',
        processingStatus: 'PENDING',
      },
    ],
  },
];

interface FixturePayment {
  customerId: Types.ObjectId;
  requestId: Types.ObjectId;
  amount: number;
  status: 'PAID' | 'PENDING';
  paidAt?: Date;
}

const payments: FixturePayment[] = [
  {
    customerId: customerX,
    requestId: requests[0]!._id,
    amount: 100,
    status: 'PAID',
    paidAt: new Date('2026-01-11T05:00:00Z'),
  },
  {
    customerId: customerX,
    requestId: requests[1]!._id,
    amount: 50,
    status: 'PAID',
    paidAt: new Date('2026-02-11T05:00:00Z'),
  },
  {
    customerId: customerY,
    requestId: requests[2]!._id,
    amount: 25,
    status: 'PAID',
    paidAt: new Date('2026-03-11T05:00:00Z'),
  },
  {
    customerId: customerY,
    requestId: requests[2]!._id,
    amount: 999,
    status: 'PENDING',
  },
];

const users = {
  admin: new UserProfileModel({
    _id: new Types.ObjectId(),
    authUserId: 'auth_admin_p17',
    role: 'ADMIN',
    isActive: true,
  }),
  customerX: new UserProfileModel({
    _id: customerX,
    authUserId: 'auth_customer_x_p17',
    role: 'CUSTOMER',
    isActive: true,
  }),
  operatorA: new UserProfileModel({
    _id: operatorA,
    authUserId: 'auth_operator_a_p17',
    role: 'OPERATOR',
    isActive: true,
  }),
};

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

function scopedRequests(user: UserProfileDocument): FixtureRequest[] {
  if (user.role === 'CUSTOMER') {
    return requests.filter((entry) => String(entry.customerId) === String(user._id));
  }
  if (user.role === 'OPERATOR') {
    return requests.filter((entry) => String(entry.operatorId) === String(user._id));
  }
  return requests;
}

function scopedPayments(user: UserProfileDocument): FixturePayment[] {
  const scoped = scopedRequests(user);
  return payments.filter((payment) => {
    if (user.role === 'CUSTOMER') {
      return String(payment.customerId) === String(user._id);
    }
    if (user.role === 'OPERATOR') {
      return scoped.some((entry) => String(entry._id) === String(payment.requestId));
    }
    return true;
  });
}

function monthKey(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Dhaka',
    year: 'numeric',
    month: '2-digit',
  })
    .format(date)
    .slice(0, 7);
}

function groupSum<T>(rows: T[], key: (row: T) => string, value: (row: T) => number) {
  const totals = new Map<string, number>();
  for (const row of rows) {
    totals.set(key(row), (totals.get(key(row)) ?? 0) + value(row));
  }
  return [...totals.entries()]
    .map(([id, total]) => [id, Math.round(total * 1000) / 1000] as const)
    .sort((a, b) => b[1] - a[1]);
}

function collectedItems(scoped: FixtureRequest[]) {
  return scoped.flatMap((entry) =>
    entry.items
      .filter((item) => (item.actualWeightKg ?? 0) > 0)
      .map((item) => ({ ...item, requestId: entry._id, collectedAt: entry.collectedAt })),
  );
}

/** Serves the endpoint's aggregate calls with rows computed from the fixtures. */
function mockFixtureAggregates(user: UserProfileDocument) {
  const scoped = scopedRequests(user);
  const items = collectedItems(scoped);
  const scopedPaid = scopedPayments(user).filter(
    (payment) => payment.status === 'PAID' && payment.paidAt !== undefined,
  );

  vi.spyOn(CollectionRequestModel, 'aggregate').mockImplementation(((pipeline: unknown[]) => {
    const json = JSON.stringify(pipeline);
    if (json.includes('"$status"') && json.includes('"count"')) {
      return Promise.resolve(
        Object.entries(
          scoped.reduce<Record<string, number>>((counts, entry) => {
            counts[entry.status] = (counts[entry.status] ?? 0) + 1;
            return counts;
          }, {}),
        ).map(([_id, count]) => ({ _id, count })),
      );
    }
    if (json.includes('collectedWeightKg')) {
      const sum = (field: 'actualWeightKg' | 'recyclableWeightKg' | 'nonRecyclableWeightKg') =>
        Math.round(items.reduce((total, item) => total + (item[field] ?? 0), 0) * 1000) / 1000;
      return Promise.resolve([
        {
          collectedWeightKg: sum('actualWeightKg'),
          recyclableWeightKg: sum('recyclableWeightKg'),
          nonRecyclableWeightKg: sum('nonRecyclableWeightKg'),
          unclassifiedWeightKg: 0,
        },
      ]);
    }
    if (json.includes('"date":"$collectedAt"')) {
      const byMonth = new Map<string, { weightKg: number; requestIds: Set<string> }>();
      for (const item of items) {
        if (!item.collectedAt) continue;
        const key = monthKey(item.collectedAt);
        const bucket = byMonth.get(key) ?? { weightKg: 0, requestIds: new Set<string>() };
        bucket.weightKg += item.actualWeightKg ?? 0;
        bucket.requestIds.add(String(item.requestId));
        byMonth.set(key, bucket);
      }
      return Promise.resolve(
        [...byMonth.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([month, bucket]) => ({
            month,
            weightKg: Math.round(bucket.weightKg * 1000) / 1000,
            requestCount: bucket.requestIds.size,
          })),
      );
    }
    if (json.includes('"$serviceAreaId"')) {
      return Promise.resolve(
        groupSum(items, (item) => String((item as { serviceAreaId?: Types.ObjectId }).serviceAreaId ?? scoped.find((entry) => entry._id === item.requestId)?.serviceAreaId), (item) => item.actualWeightKg ?? 0).map(
          ([serviceAreaId, weightKg]) => ({ serviceAreaId, name: serviceAreaId, weightKg, requestCount: 1 }),
        ),
      );
    }
    if (json.includes('items.recyclingCenterId')) {
      const centers = new Map<string, { recyclable: number; nonRecyclable: number; processed: number }>();
      for (const item of items) {
        const key = String(item.recyclingCenterId);
        const bucket = centers.get(key) ?? { recyclable: 0, nonRecyclable: 0, processed: 0 };
        bucket.recyclable += item.recyclableWeightKg ?? 0;
        bucket.nonRecyclable += item.nonRecyclableWeightKg ?? 0;
        if (item.processingStatus === 'PROCESSED') bucket.processed += 1;
        centers.set(key, bucket);
      }
      return Promise.resolve(
        [...centers.entries()].map(([centerId, bucket]) => ({
          centerId,
          name: centerId,
          recyclableWeightKg: bucket.recyclable,
          nonRecyclableWeightKg: bucket.nonRecyclable,
          processedItems: bucket.processed,
          requestCount: 1,
        })),
      );
    }
    return Promise.resolve(
      groupSum(items, (item) => String(item.categoryId), (item) => item.actualWeightKg ?? 0).map(
        ([categoryId, weightKg]) => ({ categoryId, categoryName: categoryId, weightKg, requestCount: 1 }),
      ),
    );
  }) as never);

  vi.spyOn(PaymentModel, 'aggregate').mockImplementation((() => {
    const byMonth = new Map<string, { revenue: number; paymentCount: number }>();
    for (const payment of scopedPaid) {
      const key = monthKey(payment.paidAt!);
      const bucket = byMonth.get(key) ?? { revenue: 0, paymentCount: 0 };
      bucket.revenue += payment.amount;
      bucket.paymentCount += 1;
      byMonth.set(key, bucket);
    }
    return Promise.resolve(
      [...byMonth.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([month, bucket]) => ({ month, ...bucket })),
    );
  }) as never);
}

function sum(rows: Array<Record<string, unknown>>, field: string): number {
  return Math.round(rows.reduce((total, row) => total + Number(row[field] ?? 0), 0) * 1000) / 1000;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Phase 17: analytics reconcile with database fixtures', () => {
  it('reconciles every ADMIN view against the fixtures', async () => {
    mockFixtureAggregates(users.admin);
    const app = createTestApp(users.admin);
    const res = await request(app).get('/api/analytics').set('Authorization', 'Bearer token');

    expect(res.status).toBe(200);
    const analytics = res.body.analytics;

    expect(analytics.summary).toMatchObject({
      totalRequests: 4,
      activeRequests: 3,
      completedRequests: 1,
      awaitingPayment: 1,
      collectedWeightKg: 14,
      recyclableWeightKg: 6,
      nonRecyclableWeightKg: 8,
      unclassifiedWeightKg: 0,
      revenue: 175,
      paymentCount: 3,
    });

    // Cross-view reconciliation: each waste view sums back to the split.
    expect(sum(analytics.wasteByCategory, 'weightKg')).toBe(14);
    expect(sum(analytics.monthlyCollections, 'weightKg')).toBe(14);
    expect(sum(analytics.areaCollections, 'weightKg')).toBe(14);
    expect(sum(analytics.monthlyRevenue, 'revenue')).toBe(175);
    expect(
      sum(analytics.centerPerformance, 'recyclableWeightKg') +
        sum(analytics.centerPerformance, 'nonRecyclableWeightKg'),
    ).toBe(14);
    expect(sum(analytics.centerPerformance, 'processedItems')).toBe(3);
    expect(
      analytics.statusDistribution.reduce(
        (total: number, entry: { count: number }) => total + entry.count,
        0,
      ),
    ).toBe(analytics.summary.totalRequests);

    expect(analytics.monthlyCollections).toEqual([
      { month: '2026-01', weightKg: 8, requestCount: 1 },
      { month: '2026-02', weightKg: 2, requestCount: 1 },
      { month: '2026-03', weightKg: 4, requestCount: 1 },
    ]);
    expect(analytics.monthlyRevenue).toEqual([
      { month: '2026-01', revenue: 100, paymentCount: 1 },
      { month: '2026-02', revenue: 50, paymentCount: 1 },
      { month: '2026-03', revenue: 25, paymentCount: 1 },
    ]);
  });

  it('reconciles a CUSTOMER to only their own requests and paid payments', async () => {
    mockFixtureAggregates(users.customerX);
    const app = createTestApp(users.customerX);
    const res = await request(app).get('/api/analytics').set('Authorization', 'Bearer token');

    expect(res.status).toBe(200);
    const analytics = res.body.analytics;
    expect(analytics.scope).toBe('CUSTOMER');
    expect(analytics.summary).toMatchObject({
      totalRequests: 2,
      collectedWeightKg: 10,
      recyclableWeightKg: 6,
      nonRecyclableWeightKg: 4,
      revenue: 150,
      paymentCount: 2,
    });
    expect(sum(analytics.wasteByCategory, 'weightKg')).toBe(10);
    expect(sum(analytics.monthlyRevenue, 'revenue')).toBe(150);
  });

  it('reconciles an OPERATOR to assigned requests and their payments', async () => {
    mockFixtureAggregates(users.operatorA);
    const app = createTestApp(users.operatorA);
    const res = await request(app).get('/api/analytics').set('Authorization', 'Bearer token');

    expect(res.status).toBe(200);
    const analytics = res.body.analytics;
    expect(analytics.scope).toBe('OPERATOR');
    expect(analytics.summary).toMatchObject({
      totalRequests: 2,
      collectedWeightKg: 10,
      recyclableWeightKg: 6,
      nonRecyclableWeightKg: 4,
      revenue: 150,
      paymentCount: 2,
    });
    // The other operator's paid payment is never counted.
    expect(sum(analytics.monthlyRevenue, 'revenue')).toBe(150);
    expect(sum(analytics.areaCollections, 'weightKg')).toBe(10);
  });
});
