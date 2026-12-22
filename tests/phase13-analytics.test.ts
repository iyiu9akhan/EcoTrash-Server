import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { Auth } from '../src/auth/better-auth.js';
import { CollectionRequestModel } from '../src/models/collection-request.js';
import { PaymentModel } from '../src/models/payment.js';
import { UserProfileModel } from '../src/models/user-profile.js';
import type { UserProfileDocument } from '../src/models/user-profile.js';
import {
  areaCollectionsPipeline,
  buildPaymentMatch,
  buildRequestMatch,
  centerPerformancePipeline,
  monthlyCollectionsPipeline,
  monthlyRevenuePipeline,
  parseAnalyticsRange,
  recyclingSplitPipeline,
  statusDistributionPipeline,
  wasteByCategoryPipeline,
} from '../src/routes/analytics.js';
import { createLogger } from '../src/utils/logger.js';

const FRONTEND_ORIGIN = 'http://localhost:3000';

const customer = new UserProfileModel({
  _id: new Types.ObjectId(),
  authUserId: 'auth_customer_p13',
  role: 'CUSTOMER',
  isActive: true,
});

const operator = new UserProfileModel({
  _id: new Types.ObjectId(),
  authUserId: 'auth_operator_p13',
  role: 'OPERATOR',
  isActive: true,
});

const admin = new UserProfileModel({
  _id: new Types.ObjectId(),
  authUserId: 'auth_admin_p13',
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
      verifyToken: async () => ({ sub: user.authUserId }),
    },
  });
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

/** Serves empty aggregate results while recording every pipeline. */
function mockAggregates() {
  const requestPipelines: unknown[][] = [];
  const paymentPipelines: unknown[][] = [];

  vi.spyOn(CollectionRequestModel, 'aggregate').mockImplementation(((pipeline: unknown[]) => {
    requestPipelines.push(pipeline);
    return Promise.resolve([]);
  }) as never);
  vi.spyOn(PaymentModel, 'aggregate').mockImplementation(((pipeline: unknown[]) => {
    paymentPipelines.push(pipeline);
    return Promise.resolve([]);
  }) as never);

  return { requestPipelines, paymentPipelines };
}

function firstMatch(pipeline: unknown[] | undefined): Record<string, unknown> {
  const stage = pipeline?.[0] as { $match?: Record<string, unknown> } | undefined;
  return stage?.$match ?? {};
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Phase 13: role-scoped aggregation pipelines', () => {
  it('scopes requests to customerId, operatorId, or the whole platform by role', () => {
    expect(buildRequestMatch(customer)).toEqual({ customerId: customer._id });
    expect(buildRequestMatch(operator)).toEqual({ operatorId: operator._id });
    expect(buildRequestMatch(admin)).toEqual({});
  });

  it('scopes operator revenue by joining payments to assigned requests', () => {
    const pipeline = monthlyRevenuePipeline(operator);
    const serialized = JSON.stringify(pipeline);

    expect(serialized).toContain('"$lookup"');
    expect(serialized).toContain(String(operator._id));
    expect(serialized).toContain('"status":"PAID"');
    expect(serialized).toContain('"$type":"date"');
    expect(serialized).not.toContain('estimatedTotal');
  });

  it('counts only verified paid payments for customer revenue', () => {
    const match = buildPaymentMatch(customer);
    expect(match).toMatchObject({
      status: 'PAID',
      customerId: customer._id,
      paidAt: { $type: 'date' },
    });
  });

  it('uses actual collected weights, never estimates, across every waste view', () => {
    const match = buildRequestMatch(admin);
    const pipelines = [
      wasteByCategoryPipeline(match),
      recyclingSplitPipeline(match),
      monthlyCollectionsPipeline(match),
      areaCollectionsPipeline(match),
      centerPerformancePipeline(match),
      statusDistributionPipeline(match),
    ];
    const serialized = JSON.stringify(pipelines);

    expect(serialized).toContain('actualWeightKg');
    expect(serialized).not.toContain('estimatedWeightKg');
    expect(serialized).not.toContain('estimatedTotal');
  });

  it('parses Dhaka day ranges strictly and rejects impossible dates', () => {
    const range = parseAnalyticsRange('2026-01-01', '2026-01-31');
    expect(range.from?.toISOString()).toBe('2025-12-31T18:00:00.000Z');
    expect(range.to?.toISOString()).toBe('2026-01-31T17:59:59.999Z');

    expect(() => parseAnalyticsRange('2026-02-31')).toThrow(/valid calendar date/);
  });
});

describe('Phase 13: analytics endpoint', () => {
  it('requires authentication', async () => {
    const app = createTestApp(customer);
    const res = await request(app).get('/api/analytics');
    expect(res.status).toBe(401);
  });

  it('rejects an invalid range before running any aggregation', async () => {
    const aggregates = mockAggregates();
    const app = createTestApp(customer);

    const reversed = await request(app)
      .get('/api/analytics?from=2026-02-01&to=2026-01-01')
      .set('Authorization', 'Bearer token');
    expect(reversed.status).toBe(400);

    const impossible = await request(app)
      .get('/api/analytics?from=2026-02-31')
      .set('Authorization', 'Bearer token');
    expect(impossible.status).toBe(400);

    expect(aggregates.requestPipelines).toHaveLength(0);
  });

  it('returns every view with zeroed defaults and no invented metrics', async () => {
    mockAggregates();
    const app = createTestApp(customer);

    const res = await request(app)
      .get('/api/analytics')
      .set('Authorization', 'Bearer token');

    expect(res.status).toBe(200);
    expect(res.body.analytics).toMatchObject({
      scope: 'CUSTOMER',
      summary: {
        totalRequests: 0,
        activeRequests: 0,
        completedRequests: 0,
        awaitingPayment: 0,
        collectedWeightKg: 0,
        recyclableWeightKg: 0,
        nonRecyclableWeightKg: 0,
        unclassifiedWeightKg: 0,
        revenue: 0,
        paymentCount: 0,
      },
      wasteByCategory: [],
      monthlyCollections: [],
      monthlyRevenue: [],
      areaCollections: [],
      centerPerformance: [],
    });
    expect(res.body.analytics.statusDistribution).toHaveLength(9);
    expect(
      res.body.analytics.statusDistribution.every(
        (entry: { count: number }) => entry.count === 0,
      ),
    ).toBe(true);
  });

  it('normalizes aggregation rows into the summary, full status list and BDT totals', async () => {
    const categoryId = new Types.ObjectId();
    const areaId = new Types.ObjectId();
    const centerId = new Types.ObjectId();

    vi.spyOn(CollectionRequestModel, 'aggregate').mockImplementation(((pipeline: unknown[]) => {
      const json = JSON.stringify(pipeline);
      if (json.includes('"$status"') && json.includes('"count"')) {
        return Promise.resolve([
          { _id: 'REQUESTED', count: 2 },
          { _id: 'COMPLETED', count: 1 },
          { _id: 'PAID', count: 1 },
        ]);
      }
      if (json.includes('collectedWeightKg')) {
        return Promise.resolve([
          {
            collectedWeightKg: 20,
            recyclableWeightKg: 12,
            nonRecyclableWeightKg: 6,
            unclassifiedWeightKg: 2,
          },
        ]);
      }
      if (json.includes('"date":"$collectedAt"')) {
        return Promise.resolve([{ month: '2026-01', weightKg: 20, requestCount: 2 }]);
      }
      if (json.includes('"$serviceAreaId"')) {
        return Promise.resolve([
          {
            serviceAreaId: areaId,
            name: 'Dhanmondi',
            code: 'DMD',
            weightKg: 20,
            requestCount: 2,
          },
        ]);
      }
      if (json.includes('items.recyclingCenterId')) {
        return Promise.resolve([
          {
            centerId,
            name: 'Dhaka MRF',
            code: 'MRF',
            recyclableWeightKg: 12,
            nonRecyclableWeightKg: 6,
            processedItems: 4,
            requestCount: 2,
          },
        ]);
      }
      return Promise.resolve([
        { categoryId, categoryName: 'Plastic', weightKg: 12.5, requestCount: 2 },
      ]);
    }) as never);
    vi.spyOn(PaymentModel, 'aggregate').mockResolvedValue([
      { month: '2026-01', revenue: 120.5, paymentCount: 2 },
      { month: '2026-02', revenue: 79.5, paymentCount: 1 },
    ] as never);

    const app = createTestApp(admin);
    const res = await request(app)
      .get('/api/analytics')
      .set('Authorization', 'Bearer token');

    expect(res.status).toBe(200);
    const analytics = res.body.analytics;
    expect(analytics.summary).toEqual({
      totalRequests: 4,
      activeRequests: 3,
      completedRequests: 1,
      awaitingPayment: 0,
      collectedWeightKg: 20,
      recyclableWeightKg: 12,
      nonRecyclableWeightKg: 6,
      unclassifiedWeightKg: 2,
      revenue: 200,
      paymentCount: 3,
    });
    expect(analytics.statusDistribution).toHaveLength(9);
    expect(analytics.statusDistribution).toEqual(
      expect.arrayContaining([
        { status: 'REQUESTED', count: 2 },
        { status: 'APPROVED', count: 0 },
      ]),
    );
    expect(analytics.wasteByCategory).toEqual([
      { categoryId: String(categoryId), categoryName: 'Plastic', weightKg: 12.5, requestCount: 2 },
    ]);
    expect(analytics.areaCollections[0]).toMatchObject({ name: 'Dhanmondi', weightKg: 20 });
    expect(analytics.centerPerformance[0]).toMatchObject({ name: 'Dhaka MRF', processedItems: 4 });
    expect(analytics.monthlyRevenue).toEqual([
      { month: '2026-01', revenue: 120.5, paymentCount: 2 },
      { month: '2026-02', revenue: 79.5, paymentCount: 1 },
    ]);
  });

  it('applies the caller scope to request and payment pipelines', async () => {
    const aggregates = mockAggregates();
    const app = createTestApp(operator);

    const res = await request(app)
      .get('/api/analytics?from=2026-01-01&to=2026-01-31')
      .set('Authorization', 'Bearer token');

    expect(res.status).toBe(200);
    expect(res.body.analytics.scope).toBe('OPERATOR');
    expect(res.body.analytics.range).toEqual({ from: '2026-01-01', to: '2026-01-31' });

    const scope = firstMatch(aggregates.requestPipelines[0]);
    expect(scope['operatorId']).toBe(operator._id);
    expect(scope['createdAt']).toMatchObject({
      $gte: new Date('2025-12-31T18:00:00.000Z'),
      $lte: new Date('2026-01-31T17:59:59.999Z'),
    });

    const paymentPipeline = aggregates.paymentPipelines[0] ?? [];
    expect(JSON.stringify(paymentPipeline)).toContain(String(operator._id));
  });

  it('gives ADMIN an unscoped platform-wide match', async () => {
    const aggregates = mockAggregates();
    const app = createTestApp(admin);

    const res = await request(app)
      .get('/api/analytics')
      .set('Authorization', 'Bearer token');

    expect(res.status).toBe(200);
    expect(res.body.analytics.scope).toBe('ADMIN');
    expect(firstMatch(aggregates.requestPipelines[0])).toEqual({});
  });
});

describe('Phase 13: safe advanced list queries', () => {
  it('escapes customer search input and allowlists the sort field', async () => {
    const captured: Record<string, unknown>[] = [];
    vi.spyOn(CollectionRequestModel, 'find').mockImplementation(((query: Record<string, unknown>) => {
      captured.push(query);
      return leanChain([]);
    }) as never);
    vi.spyOn(CollectionRequestModel, 'countDocuments').mockResolvedValue(0 as never);

    const app = createTestApp(customer);
    const res = await request(app)
      .get('/api/collection-requests?q=a.*(b)&sort=estimatedTotal&order=asc')
      .set('Authorization', 'Bearer token');

    expect(res.status).toBe(200);
    const query = captured[0] ?? {};
    expect(query['customerId']).toBe(customer._id);
    expect(query['$or']).toEqual(
      expect.arrayContaining([{ requestNumber: expect.any(RegExp) }]),
    );
    const pattern = (query['$or'] as { requestNumber: RegExp }[])[0]!.requestNumber;
    expect(pattern.source).toBe('a\\.\\*\\(b\\)');
    expect(pattern.flags).toContain('i');
    expect(query['$where']).toBeUndefined();
  });

  it('rejects sort fields outside the allowlist', async () => {
    const app = createTestApp(customer);
    const res = await request(app)
      .get('/api/collection-requests?sort=password')
      .set('Authorization', 'Bearer token');

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('keeps operator ownership in the query alongside search and filters', async () => {
    const captured: Record<string, unknown>[] = [];
    vi.spyOn(CollectionRequestModel, 'find').mockImplementation(((query: Record<string, unknown>) => {
      captured.push(query);
      return leanChain([]);
    }) as never);
    vi.spyOn(CollectionRequestModel, 'countDocuments').mockResolvedValue(0 as never);

    const app = createTestApp(operator);
    const areaId = new Types.ObjectId();
    const res = await request(app)
      .get(`/api/operator/collection-requests?q=ET-26&status=SCHEDULED&serviceAreaId=${areaId}`)
      .set('Authorization', 'Bearer token');

    expect(res.status).toBe(200);
    const query = captured[0] ?? {};
    expect(query['operatorId']).toBe(operator._id);
    expect(query['status']).toBe('SCHEDULED');
    expect(query['serviceAreaId']).toEqual(areaId);
    expect(query['$or']).toEqual(
      expect.arrayContaining([
        { requestNumber: expect.any(RegExp) },
        { 'customerSnapshot.name': expect.any(RegExp) },
      ]),
    );
  });

  it('scopes payment search to the caller and allowlists payment sorts', async () => {
    const captured: Record<string, unknown>[] = [];
    vi.spyOn(PaymentModel, 'find').mockImplementation(((query: Record<string, unknown>) => {
      captured.push(query);
      return leanChain([]);
    }) as never);
    vi.spyOn(PaymentModel, 'countDocuments').mockResolvedValue(0 as never);

    const app = createTestApp(customer);
    const res = await request(app)
      .get('/api/payments?q=ECO-&status=PAID&sort=amount&order=desc')
      .set('Authorization', 'Bearer token');

    expect(res.status).toBe(200);
    const query = captured[0] ?? {};
    expect(query['customerId']).toBe(customer._id);
    expect(query['status']).toBe('PAID');
    expect(query['$or']).toEqual(
      expect.arrayContaining([{ transactionId: expect.any(RegExp) }]),
    );

    const invalid = await request(app)
      .get('/api/payments?sort=gatewayResponse')
      .set('Authorization', 'Bearer token');
    expect(invalid.status).toBe(400);
  });
});
