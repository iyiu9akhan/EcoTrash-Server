import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { Auth } from '../src/auth/better-auth.js';
import { CollectionRequestModel } from '../src/models/collection-request.js';
import { NotificationModel } from '../src/models/notification.js';
import { PaymentModel, type Payment } from '../src/models/payment.js';
import { UserProfileModel, type UserProfileDocument } from '../src/models/user-profile.js';
import type { SslcommerzClient, SslcommerzIntegration } from '../src/services/sslcommerz.js';
import { createLogger } from '../src/utils/logger.js';

const FRONTEND_ORIGIN = 'http://localhost:3000';

const sslConfig = {
  storeId: 'ecotrash_sandbox_store',
  storePass: 'ecotrash_sandbox_pass',
  isLive: false,
  successUrl: 'https://tunnel.example/api/payments/sslcommerz/success',
  failUrl: 'https://tunnel.example/api/payments/sslcommerz/fail',
  cancelUrl: 'https://tunnel.example/api/payments/sslcommerz/cancel',
  ipnUrl: 'https://tunnel.example/api/payments/sslcommerz/ipn',
};

const customer = new UserProfileModel({
  _id: new Types.ObjectId(),
  authUserId: 'auth_customer_pay',
  role: 'CUSTOMER',
  isActive: true,
  phone: '+8801700000001',
});

const operator = new UserProfileModel({
  _id: new Types.ObjectId(),
  authUserId: 'auth_operator_pay',
  role: 'OPERATOR',
  isActive: true,
});

function createTestApp(user: UserProfileDocument, sslcommerzIntegration?: SslcommerzIntegration) {
  vi.spyOn(UserProfileModel, 'findOne').mockReturnValue(user as never);

  return createApp({
    frontendOrigin: FRONTEND_ORIGIN,
    logger: createLogger('silent'),
    authIntegration: {
      auth: {} as Auth,
      verifyToken: async () => ({
        sub: user.authUserId,
        name: 'Payment Customer',
        email: 'payer@ecotrash.example',
      }),
    },
    ...(sslcommerzIntegration ? { sslcommerzIntegration } : {}),
  });
}

function makeAwaitingPaymentRequest(overrides: Record<string, unknown> = {}) {
  return new CollectionRequestModel({
    _id: new Types.ObjectId(),
    requestNumber: 'REQ-2026-0001',
    customerId: customer._id,
    customerSnapshot: {
      profileId: customer._id,
      authUserId: customer.authUserId,
      name: 'Payment Customer',
      email: 'payer@ecotrash.example',
      phone: '+8801700000001',
    },
    serviceAreaId: new Types.ObjectId(),
    pickupAddress: 'House 12, Road 5, Dhanmondi',
    status: 'AWAITING_PAYMENT',
    paymentStatus: 'UNPAID',
    items: [
      {
        categoryId: new Types.ObjectId(),
        categoryName: 'Plastic',
        unitPriceAtRequest: 25,
        estimatedWeightKg: 4,
        actualWeightKg: 5,
      },
    ],
    estimatedTotal: 100,
    finalAmount: 125,
    currency: 'BDT',
    statusHistory: [{ status: 'AWAITING_PAYMENT', changedAt: new Date() }],
    ...overrides,
  });
}

type StoredPayment = Payment & { _id: Types.ObjectId };

function setupInMemoryStore(initialRequest: ReturnType<typeof makeAwaitingPaymentRequest>) {
  const payments: StoredPayment[] = [];
  const notifications: Array<Record<string, unknown>> = [];

  vi.spyOn(CollectionRequestModel, 'findOne').mockImplementation(((query: Record<string, unknown>) => {
    const matchesId =
      query['_id'] === undefined || String(query['_id']) === String(initialRequest._id);
    const matchesCustomer =
      query['customerId'] === undefined ||
      String(query['customerId']) === String(initialRequest.customerId);
    return Promise.resolve(matchesId && matchesCustomer ? initialRequest : null);
  }) as never);

  vi.spyOn(CollectionRequestModel, 'findOneAndUpdate').mockImplementation(((
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
  ) => {
    const matchesId = String(filter['_id']) === String(initialRequest._id);
    const matchesStatus =
      filter['status'] === undefined || filter['status'] === initialRequest.status;
    let matchesPaymentStatus = true;
    const psFilter = filter['paymentStatus'] as Record<string, unknown> | string | undefined;
    if (typeof psFilter === 'string') {
      matchesPaymentStatus = initialRequest.paymentStatus === psFilter;
    } else if (psFilter && typeof psFilter === 'object') {
      if (Array.isArray(psFilter['$in'])) {
        matchesPaymentStatus = psFilter['$in'].includes(initialRequest.paymentStatus);
      }
      if (psFilter['$ne'] !== undefined) {
        matchesPaymentStatus = initialRequest.paymentStatus !== psFilter['$ne'];
      }
    }

    if (!matchesId || !matchesStatus || !matchesPaymentStatus) {
      return Promise.resolve(null);
    }

    const setFields = (update['$set'] ?? {}) as Record<string, unknown>;
    if (typeof setFields['paymentStatus'] === 'string') {
      initialRequest.paymentStatus = setFields['paymentStatus'] as never;
    }
    if (typeof setFields['status'] === 'string') {
      initialRequest.status = setFields['status'] as never;
    }
    const pushFields = (update['$push'] ?? {}) as Record<string, unknown>;
    if (pushFields['statusHistory']) {
      initialRequest.statusHistory.push(pushFields['statusHistory'] as never);
    }

    return Promise.resolve(initialRequest);
  }) as never);

  vi.spyOn(PaymentModel, 'create').mockImplementation((async (doc: Record<string, unknown>) => {
    const now = new Date();
    const created: StoredPayment = {
      _id: new Types.ObjectId(),
      collectionRequestId: doc['collectionRequestId'] as Types.ObjectId,
      customerId: doc['customerId'] as Types.ObjectId,
      amount: doc['amount'] as number,
      currency: (doc['currency'] as string) ?? 'BDT',
      status: (doc['status'] as StoredPayment['status']) ?? 'PENDING',
      ...(typeof doc['provider'] === 'string' ? { provider: doc['provider'] } : {}),
      ...(typeof doc['transactionId'] === 'string'
        ? { transactionId: doc['transactionId'] }
        : {}),
      ...(typeof doc['idempotencyKey'] === 'string'
        ? { idempotencyKey: doc['idempotencyKey'] }
        : {}),
      createdAt: now,
      updatedAt: now,
    };
    payments.push(created);
    return created;
  }) as never);

  vi.spyOn(PaymentModel, 'findByIdAndUpdate').mockImplementation(((
    id: Types.ObjectId,
    update: Record<string, unknown>,
  ) => {
    const found = payments.find((p) => String(p._id) === String(id)) ?? null;
    if (found) {
      Object.assign(found, (update['$set'] ?? {}) as Record<string, unknown>, {
        updatedAt: new Date(),
      });
    }
    return { lean: async () => found };
  }) as never);

  vi.spyOn(PaymentModel, 'findOne').mockImplementation(((query: Record<string, unknown>) => {
    const found =
      payments.find((p) => {
        if (query['transactionId'] && p.transactionId !== query['transactionId']) return false;
        if (
          query['collectionRequestId'] &&
          String(p.collectionRequestId) !== String(query['collectionRequestId'])
        ) {
          return false;
        }
        if (query['status'] && p.status !== query['status']) return false;
        const idFilter = query['_id'] as Record<string, unknown> | undefined;
        if (idFilter?.['$ne'] && String(p._id) === String(idFilter['$ne'])) return false;
        return true;
      }) ?? null;
    return { lean: async () => found };
  }) as never);

  vi.spyOn(PaymentModel, 'findById').mockImplementation(((id: Types.ObjectId) => {
    const found = payments.find((p) => String(p._id) === String(id)) ?? null;
    return { lean: async () => found };
  }) as never);

  vi.spyOn(PaymentModel, 'findOneAndUpdate').mockImplementation(((
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
  ) => {
    const found =
      payments.find((p) => {
        if (filter['_id'] && String(p._id) !== String(filter['_id'])) return false;
        const statusFilter = filter['status'];
        if (typeof statusFilter === 'string' && p.status !== statusFilter) return false;
        if (statusFilter && typeof statusFilter === 'object') {
          const allowed = (statusFilter as { $in?: string[] })['$in'];
          if (Array.isArray(allowed) && !allowed.includes(p.status)) return false;
        }
        return true;
      }) ?? null;

    if (!found) {
      return { lean: async () => null };
    }

    const setFields = (update['$set'] ?? {}) as Record<string, unknown>;
    Object.assign(found, setFields, { updatedAt: new Date() });
    const unsetFields = (update['$unset'] ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(unsetFields)) {
      delete (found as unknown as Record<string, unknown>)[key];
    }

    return { lean: async () => found };
  }) as never);

  vi.spyOn(NotificationModel, 'create').mockImplementation((async (doc: Record<string, unknown>) => {
    notifications.push(doc);
    return doc;
  }) as never);

  return { payments, notifications };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SSLCommerz payment session, callbacks, IPN, and retry', () => {
  it('returns 503 when SSLCommerz callback URLs are not configured yet', async () => {
    const reqDoc = makeAwaitingPaymentRequest();
    setupInMemoryStore(reqDoc);

    const app = createTestApp(customer, {
      config: { storeId: 'id', storePass: 'pass', isLive: false },
    });

    const response = await request(app)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });

    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('PAYMENT_GATEWAY_NOT_CONFIGURED');
  });

  it('rejects session creation for non-customer roles and non-AWAITING_PAYMENT requests', async () => {
    const reqDoc = makeAwaitingPaymentRequest({ status: 'SCHEDULED' });
    setupInMemoryStore(reqDoc);

    const operatorApp = createTestApp(operator, { config: sslConfig });
    const opRes = await request(operatorApp)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });
    expect(opRes.status).toBe(403);

    const customerApp = createTestApp(customer, { config: sslConfig });
    const statusRes = await request(customerApp)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });
    expect(statusRes.status).toBe(409);
    expect(statusRes.body.error.code).toBe('INVALID_REQUEST_STATUS');
  });

  it('creates a PENDING payment before calling SSLCommerz and returns gatewayUrl', async () => {
    const reqDoc = makeAwaitingPaymentRequest();
    const { payments } = setupInMemoryStore(reqDoc);

    const initSpy = vi.fn(async (payload: Record<string, unknown>) => {
      // Payment must already be persisted as PENDING before SSLCommerz init is called.
      expect(payments).toHaveLength(1);
      expect(payments[0]?.status).toBe('PENDING');
      expect(payload['success_url']).toBe(sslConfig.successUrl);
      expect(payload['fail_url']).toBe(sslConfig.failUrl);
      expect(payload['cancel_url']).toBe(sslConfig.cancelUrl);
      expect(payload['ipn_url']).toBe(sslConfig.ipnUrl);
      expect(payload['total_amount']).toBe(125);
      expect(payload['currency']).toBe('BDT');
      expect(payload['value_a']).toBe(String(reqDoc._id));

      return {
        status: 'SUCCESS',
        sessionkey: 'sess_123',
        GatewayPageURL: 'https://sandbox.sslcommerz.com/gwprocess/v4/gw.php?Q=PAY',
      };
    });

    const client: SslcommerzClient = {
      init: initSpy,
      validate: vi.fn(),
    };

    const app = createTestApp(customer, { config: sslConfig, client });
    const response = await request(app)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });

    expect(response.status).toBe(201);
    expect(initSpy).toHaveBeenCalledTimes(1);
    expect(response.body.gatewayUrl).toBe(
      'https://sandbox.sslcommerz.com/gwprocess/v4/gw.php?Q=PAY',
    );
    expect(response.body.transactionId).toMatch(/^ECO-[A-F0-9]{16}$/);
    expect(payments[0]?.idempotencyKey).toBeTruthy();
    expect(reqDoc.paymentStatus).toBe('PENDING');
  });

  it('validates success callback via SSLCommerz Validation API, updates request & payment atomically, and redirects', async () => {
    const reqDoc = makeAwaitingPaymentRequest();
    const { payments, notifications } = setupInMemoryStore(reqDoc);

    const validateSpy = vi.fn(async ({ val_id }: { val_id: string }) => ({
      status: 'VALID',
      tran_id: payments[0]?.transactionId ?? '',
      val_id,
      amount: '125.00',
      currency: 'BDT',
      store_id: sslConfig.storeId,
      bank_tran_id: 'BANK_TXN_001',
      card_type: 'VISA-Dutch Bangla',
      value_a: String(reqDoc._id),
    }));

    const client: SslcommerzClient = {
      init: vi.fn(async () => ({
        status: 'SUCCESS',
        sessionkey: 'sess_ok',
        GatewayPageURL: 'https://sandbox.sslcommerz.com/pay',
      })),
      validate: validateSpy,
    };

    const app = createTestApp(customer, { config: sslConfig, client });
    const sessionRes = await request(app)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });

    const tranId = sessionRes.body.transactionId as string;

    const successRes = await request(app)
      .post('/api/payments/sslcommerz/success')
      .type('form')
      .send({
        tran_id: tranId,
        val_id: 'VAL_001',
        amount: '125.00',
        currency: 'BDT',
        store_id: sslConfig.storeId,
        value_a: String(reqDoc._id),
      });

    expect(successRes.status).toBe(303);
    expect(successRes.headers['location']).toContain('/dashboard/payments/return?outcome=success');
    expect(validateSpy).toHaveBeenCalledWith({ val_id: 'VAL_001' });
    expect(payments[0]?.status).toBe('PAID');
    expect(payments[0]?.providerPaymentId).toBe('VAL_001');
    expect(payments[0]?.bankTransactionId).toBe('BANK_TXN_001');
    expect(reqDoc.paymentStatus).toBe('PAID');
    expect(reqDoc.status).toBe('PAID');
    expect(notifications).toHaveLength(1);
  });

  it('is idempotent on duplicate IPN and duplicate success callbacks', async () => {
    const reqDoc = makeAwaitingPaymentRequest();
    const { payments } = setupInMemoryStore(reqDoc);

    const validateSpy = vi.fn(async ({ val_id }: { val_id: string }) => ({
      status: 'VALIDATED',
      tran_id: payments[0]?.transactionId ?? '',
      val_id,
      amount: '125.00',
      currency: 'BDT',
      store_id: sslConfig.storeId,
      value_a: String(reqDoc._id),
    }));

    const client: SslcommerzClient = {
      init: vi.fn(async () => ({
        status: 'SUCCESS',
        GatewayPageURL: 'https://sandbox.sslcommerz.com/pay',
      })),
      validate: validateSpy,
    };

    const app = createTestApp(customer, { config: sslConfig, client });
    const sessionRes = await request(app)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });

    const tranId = sessionRes.body.transactionId as string;

    const ipn1 = await request(app)
      .post('/api/payments/sslcommerz/ipn')
      .type('form')
      .send({ tran_id: tranId, val_id: 'VAL_IPN_1', amount: '125.00', currency: 'BDT' });

    expect(ipn1.status).toBe(200);
    expect(ipn1.body.received).toBe(true);
    expect(ipn1.body.idempotent).toBe(false);

    const ipn2 = await request(app)
      .post('/api/payments/sslcommerz/ipn')
      .type('form')
      .send({ tran_id: tranId, val_id: 'VAL_IPN_1', amount: '125.00', currency: 'BDT' });

    expect(ipn2.status).toBe(200);
    expect(ipn2.body.received).toBe(true);
    expect(ipn2.body.idempotent).toBe(true);

    const dupSuccess = await request(app)
      .post('/api/payments/sslcommerz/success')
      .set('Accept', 'application/json')
      .send({ tran_id: tranId, val_id: 'VAL_IPN_1', amount: '125.00', currency: 'BDT' });

    expect(dupSuccess.status).toBe(200);
    expect(dupSuccess.body.idempotent).toBe(true);
    expect(validateSpy).toHaveBeenCalledTimes(1);
    expect(payments).toHaveLength(1);
  });

  it('rejects altered amounts, audits the attempt, and never marks the request PAID', async () => {
    const reqDoc = makeAwaitingPaymentRequest();
    const { payments } = setupInMemoryStore(reqDoc);

    const client: SslcommerzClient = {
      init: vi.fn(async () => ({
        status: 'SUCCESS',
        GatewayPageURL: 'https://sandbox.sslcommerz.com/pay',
      })),
      validate: vi.fn(async ({ val_id }: { val_id: string }) => ({
        status: 'VALID',
        tran_id: payments[0]?.transactionId ?? '',
        val_id,
        amount: '10.00', // Tampered amount!
        currency: 'BDT',
        store_id: sslConfig.storeId,
        value_a: String(reqDoc._id),
      })),
    };

    const app = createTestApp(customer, { config: sslConfig, client });
    const sessionRes = await request(app)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });

    const tranId = sessionRes.body.transactionId as string;

    const ipnRes = await request(app)
      .post('/api/payments/sslcommerz/ipn')
      .type('form')
      .send({ tran_id: tranId, val_id: 'VAL_TAMPER', amount: '10.00', currency: 'BDT' });

    expect(ipnRes.status).toBe(422);
    expect(ipnRes.body.received).toBe(false);
    // A tampered callback is audit data only: the attempt stays reconcilable.
    expect(payments[0]?.status).toBe('PENDING');
    expect(payments[0]?.lastCallbackReason).toMatch(/amount mismatch/);
    expect(reqDoc.paymentStatus).toBe('PENDING');
    expect(reqDoc.status).toBe('AWAITING_PAYMENT');
  });

  it('handles fail and cancel callbacks and supports retrying with a fresh transactionId', async () => {
    const reqDoc = makeAwaitingPaymentRequest();
    const { payments } = setupInMemoryStore(reqDoc);

    const client: SslcommerzClient = {
      init: vi.fn(async () => ({
        status: 'SUCCESS',
        GatewayPageURL: 'https://sandbox.sslcommerz.com/pay',
      })),
      validate: vi.fn(async ({ val_id }: { val_id: string }) => ({
        status: 'VALID',
        tran_id: payments[payments.length - 1]?.transactionId ?? '',
        val_id,
        amount: '125.00',
        currency: 'BDT',
        store_id: sslConfig.storeId,
        value_a: String(reqDoc._id),
      })),
    };

    const app = createTestApp(customer, { config: sslConfig, client });

    // Attempt 1 -> fail
    const s1 = await request(app)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });
    const tran1 = s1.body.transactionId as string;

    const failRes = await request(app)
      .post('/api/payments/sslcommerz/fail')
      .type('form')
      .send({ tran_id: tran1, error: 'Insufficient funds' });

    expect(failRes.status).toBe(303);
    expect(failRes.headers['location']).toContain('outcome=failed');
    // Unauthenticated fail callbacks are audit-only: nothing is downgraded.
    expect(payments[0]?.status).toBe('PENDING');
    expect(payments[0]?.lastCallbackOutcome).toBe('gateway_failed');
    expect(payments[0]?.lastCallbackReason).toBe('Insufficient funds');
    expect(reqDoc.paymentStatus).toBe('PENDING');

    // Attempt 2 -> cancel
    const s2 = await request(app)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });
    const tran2 = s2.body.transactionId as string;
    expect(tran2).not.toBe(tran1);

    const cancelRes = await request(app)
      .post('/api/payments/sslcommerz/cancel')
      .type('form')
      .send({ tran_id: tran2 });

    expect(cancelRes.status).toBe(303);
    expect(cancelRes.headers['location']).toContain('outcome=cancelled');
    expect(payments[1]?.status).toBe('PENDING');
    expect(payments[1]?.lastCallbackOutcome).toBe('gateway_cancelled');
    expect(reqDoc.paymentStatus).toBe('PENDING');

    // Attempt 3 -> verified success
    const s3 = await request(app)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });
    const tran3 = s3.body.transactionId as string;
    expect(tran3).not.toBe(tran2);

    const successRes = await request(app)
      .post('/api/payments/sslcommerz/success')
      .type('form')
      .send({ tran_id: tran3, val_id: 'VAL_RETRY_OK', amount: '125.00', currency: 'BDT' });

    expect(successRes.status).toBe(303);
    expect(successRes.headers['location']).toContain('outcome=success');
    expect(payments).toHaveLength(3);
    expect(payments[0]?.status).toBe('PENDING');
    expect(payments[1]?.status).toBe('PENDING');
    expect(payments[2]?.status).toBe('PAID');
    expect(reqDoc.paymentStatus).toBe('PAID');
    expect(reqDoc.status).toBe('PAID');
  });

  it('returns 404 when the collection request belongs to another customer', async () => {
    const reqDoc = makeAwaitingPaymentRequest({ customerId: new Types.ObjectId() });
    setupInMemoryStore(reqDoc);

    const app = createTestApp(customer, {
      config: sslConfig,
      client: {
        init: vi.fn(),
        validate: vi.fn(),
      },
    });

    const response = await request(app)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('COLLECTION_REQUEST_NOT_FOUND');
  });

  it('refuses a new session once the request is already paid', async () => {
    const reqDoc = makeAwaitingPaymentRequest({ status: 'PAID', paymentStatus: 'PAID' });
    setupInMemoryStore(reqDoc);

    const app = createTestApp(customer, {
      config: sslConfig,
      client: { init: vi.fn(), validate: vi.fn() },
    });

    const response = await request(app)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('PAYMENT_ALREADY_COMPLETED');
  });

  it('returns 400 without tran_id/val_id and 404 for an unknown transaction', async () => {
    const reqDoc = makeAwaitingPaymentRequest();
    setupInMemoryStore(reqDoc);
    const app = createTestApp(customer, { config: sslConfig });

    const missing = await request(app)
      .post('/api/payments/sslcommerz/ipn')
      .type('form')
      .send({ tran_id: 'ECO-UNKNOWN', val_id: 'VAL_X' });
    expect(missing.status).toBe(404);
    expect(missing.body.reason).toMatch(/not found/);

    const incomplete = await request(app)
      .post('/api/payments/sslcommerz/ipn')
      .type('form')
      .send({ tran_id: 'ECO-UNKNOWN' });
    expect(incomplete.status).toBe(400);
  });

  it('returns 502 and keeps the attempt PENDING when the validation API is unavailable', async () => {
    const reqDoc = makeAwaitingPaymentRequest();
    const { payments } = setupInMemoryStore(reqDoc);

    const app = createTestApp(customer, {
      config: sslConfig,
      client: {
        init: vi.fn(async () => ({
          status: 'SUCCESS',
          GatewayPageURL: 'https://sandbox.sslcommerz.com/pay',
        })),
        validate: vi.fn(async () => {
          throw new Error('Validation gateway timeout');
        }),
      },
    });

    const sessionRes = await request(app)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });

    const ipnRes = await request(app)
      .post('/api/payments/sslcommerz/ipn')
      .type('form')
      .send({ tran_id: sessionRes.body.transactionId, val_id: 'VAL_TIMEOUT' });

    expect(ipnRes.status).toBe(502);
    expect(ipnRes.body.received).toBe(false);
    // A transient validation failure must not burn the attempt.
    expect(payments[0]?.status).toBe('PENDING');
    expect(reqDoc.status).toBe('AWAITING_PAYMENT');
  });

  it('rejects a tampered callback payload before calling the validation API', async () => {
    const reqDoc = makeAwaitingPaymentRequest();
    const { payments } = setupInMemoryStore(reqDoc);
    const validateSpy = vi.fn();

    const app = createTestApp(customer, {
      config: sslConfig,
      client: {
        init: vi.fn(async () => ({
          status: 'SUCCESS',
          GatewayPageURL: 'https://sandbox.sslcommerz.com/pay',
        })),
        validate: validateSpy,
      },
    });

    const sessionRes = await request(app)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });

    const res = await request(app)
      .post('/api/payments/sslcommerz/ipn')
      .type('form')
      .send({
        tran_id: sessionRes.body.transactionId,
        val_id: 'VAL_TAMPER',
        value_a: String(new Types.ObjectId()),
      });

    expect(res.status).toBe(422);
    expect(res.body.reason).toMatch(/callback payload/);
    expect(validateSpy).not.toHaveBeenCalled();
    expect(payments[0]?.status).toBe('PENDING');
    expect(payments[0]?.lastCallbackReason).toMatch(/callback payload/);
    expect(reqDoc.status).toBe('AWAITING_PAYMENT');
  });

  const validationMismatches: Array<{
    label: string;
    override: Record<string, unknown>;
    reason: RegExp;
  }> = [
    {
      label: 'a non-VALID gateway status',
      override: { status: 'INVALID' },
      reason: /validation returned status/,
    },
    {
      label: 'a transaction id that does not match the stored attempt',
      override: { tran_id: 'ECO-SOMEONE-ELSE' },
      reason: /Transaction ID mismatch/,
    },
    {
      label: 'an amount that does not match the stored attempt',
      override: { amount: '124.00' },
      reason: /amount mismatch/,
    },
    {
      label: 'a currency that does not match the stored attempt',
      override: { currency: 'USD' },
      reason: /Currency mismatch/,
    },
    {
      label: 'a merchant store id that does not match ours',
      override: { store_id: 'attacker_store' },
      reason: /Merchant store identity mismatch/,
    },
    {
      label: 'a collection request reference that does not match',
      override: { value_a: String(new Types.ObjectId()) },
      reason: /Collection request reference mismatch/,
    },
  ];

  for (const scenario of validationMismatches) {
    it(`rejects ${scenario.label} from the validation API`, async () => {
      const reqDoc = makeAwaitingPaymentRequest();
      const { payments } = setupInMemoryStore(reqDoc);

      const app = createTestApp(customer, {
        config: sslConfig,
        client: {
          init: vi.fn(async () => ({
            status: 'SUCCESS',
            GatewayPageURL: 'https://sandbox.sslcommerz.com/pay',
          })),
          validate: vi.fn(async ({ val_id }: { val_id: string }) => ({
            status: 'VALID',
            tran_id: payments[0]?.transactionId ?? '',
            val_id,
            amount: '125.00',
            currency: 'BDT',
            store_id: sslConfig.storeId,
            value_a: String(reqDoc._id),
            store_passwd: 'must-never-be-stored',
            ...scenario.override,
          })),
        },
      });

      const sessionRes = await request(app)
        .post('/api/payments/sslcommerz/session')
        .set('Authorization', 'Bearer token')
        .send({ collectionRequestId: String(reqDoc._id) });

      const res = await request(app)
        .post('/api/payments/sslcommerz/ipn')
        .type('form')
        .send({ tran_id: sessionRes.body.transactionId, val_id: 'VAL_MISMATCH' });

      expect(res.status).toBe(422);
      expect(res.body.reason).toMatch(scenario.reason);
      expect(payments[0]?.status).toBe('PENDING');
      expect(payments[0]?.lastCallbackReason).toMatch(scenario.reason);
      expect(reqDoc.status).toBe('AWAITING_PAYMENT');
      expect(reqDoc.paymentStatus).toBe('PENDING');
      // The gateway secret must never be persisted with the response.
      expect(JSON.stringify(payments[0]?.gatewayResponse ?? {})).not.toContain(
        'must-never-be-stored',
      );
    });
  }

  it('rejects a second PAID transaction for the same collection request', async () => {
    const reqDoc = makeAwaitingPaymentRequest();
    const { payments } = setupInMemoryStore(reqDoc);

    const app = createTestApp(customer, {
      config: sslConfig,
      client: {
        init: vi.fn(async () => ({
          status: 'SUCCESS',
          GatewayPageURL: 'https://sandbox.sslcommerz.com/pay',
        })),
        validate: vi.fn(async ({ val_id }: { val_id: string }) => ({
          status: 'VALID',
          tran_id: payments[0]?.transactionId ?? '',
          val_id,
          amount: '125.00',
          currency: 'BDT',
          store_id: sslConfig.storeId,
          value_a: String(reqDoc._id),
        })),
      },
    });

    const sessionRes = await request(app)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });

    // Another transaction already settled this request.
    payments.push({
      _id: new Types.ObjectId(),
      collectionRequestId: reqDoc._id,
      customerId: customer._id,
      amount: 125,
      currency: 'BDT',
      status: 'PAID',
      paidAt: new Date(),
      transactionId: 'ECO-ALREADY-PAID',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await request(app)
      .post('/api/payments/sslcommerz/ipn')
      .type('form')
      .send({ tran_id: sessionRes.body.transactionId, val_id: 'VAL_SECOND' });

    expect(res.status).toBe(409);
    expect(res.body.reason).toMatch(/already been paid/);
    // A possible double charge is left pending for manual reconciliation.
    expect(payments[0]?.status).toBe('PENDING');
    expect(payments[0]?.lastCallbackReason).toMatch(/already been paid/);
    expect(reqDoc.status).toBe('AWAITING_PAYMENT');
  });

  it('never downgrades a PAID payment when a late fail/cancel callback arrives', async () => {
    const reqDoc = makeAwaitingPaymentRequest();
    const { payments } = setupInMemoryStore(reqDoc);

    const app = createTestApp(customer, {
      config: sslConfig,
      client: {
        init: vi.fn(async () => ({
          status: 'SUCCESS',
          GatewayPageURL: 'https://sandbox.sslcommerz.com/pay',
        })),
        validate: vi.fn(async ({ val_id }: { val_id: string }) => ({
          status: 'VALID',
          tran_id: payments[0]?.transactionId ?? '',
          val_id,
          amount: '125.00',
          currency: 'BDT',
          store_id: sslConfig.storeId,
          value_a: String(reqDoc._id),
        })),
      },
    });

    const sessionRes = await request(app)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });
    const tranId = sessionRes.body.transactionId as string;

    await request(app)
      .post('/api/payments/sslcommerz/success')
      .type('form')
      .send({ tran_id: tranId, val_id: 'VAL_LATE_FAIL' });
    expect(payments[0]?.status).toBe('PAID');
    expect(reqDoc.paymentStatus).toBe('PAID');

    const lateFail = await request(app)
      .post('/api/payments/sslcommerz/fail')
      .type('form')
      .send({ tran_id: tranId, error: 'late gateway noise' });
    expect(lateFail.status).toBe(303);
    expect(payments[0]?.status).toBe('PAID');
    expect(reqDoc.paymentStatus).toBe('PAID');
    expect(reqDoc.status).toBe('PAID');
  });

  it('reconciles a FAILED attempt to PAID when a validated success callback arrives', async () => {
    const reqDoc = makeAwaitingPaymentRequest();
    const { payments } = setupInMemoryStore(reqDoc);

    const client: SslcommerzClient = {
      init: vi.fn(async () => ({
        status: 'SUCCESS',
        GatewayPageURL: 'https://sandbox.sslcommerz.com/pay',
      })),
      validate: vi.fn(async ({ val_id }: { val_id: string }) => ({
        status: 'VALID',
        tran_id: payments[0]?.transactionId ?? '',
        val_id,
        amount: '125.00',
        currency: 'BDT',
        store_id: sslConfig.storeId,
        value_a: String(reqDoc._id),
      })),
    };

    const app = createTestApp(customer, { config: sslConfig, client });
    const sessionRes = await request(app)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer token')
      .send({ collectionRequestId: String(reqDoc._id) });

    // Simulate an earlier (verified or legacy) callback that failed the
    // attempt before the gateway confirmed the payment.
    payments[0]!.status = 'FAILED';
    payments[0]!.failureReason = 'Earlier fail callback';

    const successRes = await request(app)
      .post('/api/payments/sslcommerz/success')
      .type('form')
      .send({
        tran_id: sessionRes.body.transactionId,
        val_id: 'VAL_RECONCILE',
        amount: '125.00',
        currency: 'BDT',
        store_id: sslConfig.storeId,
        value_a: String(reqDoc._id),
      });

    expect(successRes.status).toBe(303);
    expect(successRes.headers['location']).toContain('outcome=success');
    expect(payments[0]?.status).toBe('PAID');
    expect(payments[0]?.failureReason).toBeUndefined();
    expect(reqDoc.paymentStatus).toBe('PAID');
    expect(reqDoc.status).toBe('PAID');
  });

  it('rate limits session creation per customer', async () => {
    const reqDoc = makeAwaitingPaymentRequest();
    setupInMemoryStore(reqDoc);

    const client: SslcommerzClient = {
      init: vi.fn(async () => ({
        status: 'SUCCESS',
        GatewayPageURL: 'https://sandbox.sslcommerz.com/pay',
      })),
      validate: vi.fn(),
    };

    const app = createTestApp(customer, { config: sslConfig, client });
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 21; attempt += 1) {
      const response = await request(app)
        .post('/api/payments/sslcommerz/session')
        .set('Authorization', 'Bearer token')
        .send({ collectionRequestId: String(reqDoc._id) });
      statuses.push(response.status);
    }

    expect(statuses.slice(0, 20).every((status) => status === 201)).toBe(true);
    expect(statuses[20]).toBe(429);
  });

  it('rate limits gateway callbacks', async () => {
    const reqDoc = makeAwaitingPaymentRequest();
    setupInMemoryStore(reqDoc);
    const app = createTestApp(customer, { config: sslConfig });

    let lastStatus = 0;
    for (let attempt = 0; attempt < 121; attempt += 1) {
      const response = await request(app)
        .post('/api/payments/sslcommerz/fail')
        .type('form')
        .send({});
      lastStatus = response.status;
    }

    expect(lastStatus).toBe(429);
  });
});
