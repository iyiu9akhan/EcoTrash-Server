import { randomBytes, randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import { requireAuth, requireRole, type AuthDependencies } from '../middleware/auth.js';
import { createRateLimit } from '../middleware/rate-limit.js';
import { CollectionRequestModel } from '../models/collection-request.js';
import { NotificationModel } from '../models/notification.js';
import { PaymentModel } from '../models/payment.js';
import type { Payment } from '../models/payment.js';
import {
  requireSslcommerzCredentials,
  requireSslcommerzSessionConfig,
  resolveSslcommerzClient,
  type SslcommerzIntegration,
  type SslcommerzValidationResponse,
} from '../services/sslcommerz.js';
import { PAYMENT_STATUSES } from '../types/enums.js';
import {
  buildSort,
  escapeRegExp,
  objectIdSchema,
  paginationMeta,
  parsePagination,
  sortOrderSchema,
  toObjectId,
} from '../utils/validation.js';

export interface PaymentRouterOptions {
  authDependencies: AuthDependencies;
  frontendOrigin?: string;
  sslcommerzIntegration?: SslcommerzIntegration;
}

type PaymentLike = Payment & { _id: Types.ObjectId };

interface RequestRef {
  id: string;
  requestNumber: string | null;
  status: string;
}

const AMOUNT_EPSILON = 0.01;
const VALID_GATEWAY_STATUSES = new Set(['VALID', 'VALIDATED']);
const CALLBACK_REASON_MAX_LENGTH = 1_000;

const listQuerySchema = z.object({
  status: z.enum(PAYMENT_STATUSES).optional(),
  q: z.string().trim().max(120).optional(),
  sort: z.enum(['createdAt', 'paidAt', 'amount', 'status']).optional(),
  order: sortOrderSchema,
});

const createSessionSchema = z
  .object({
    collectionRequestId: objectIdSchema,
  })
  .strict();

const callbackPayloadSchema = z
  .object({
    tran_id: z.string().trim().min(1).optional(),
    val_id: z.string().trim().min(1).optional(),
    amount: z.union([z.string(), z.number()]).optional(),
    currency: z.string().trim().optional(),
    currency_type: z.string().trim().optional(),
    status: z.string().trim().optional(),
    store_id: z.string().trim().optional(),
    bank_tran_id: z.string().trim().optional(),
    card_type: z.string().trim().optional(),
    value_a: z.string().trim().optional(),
    value_b: z.string().trim().optional(),
    error: z.string().trim().optional(),
  })
  .passthrough();

type CallbackPayload = z.infer<typeof callbackPayloadSchema>;

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function generateTransactionId(): string {
  return `ECO-${randomBytes(8).toString('hex').toUpperCase()}`;
}

function sanitizeGatewayResponse(
  response: SslcommerzValidationResponse,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = { ...response };
  delete sanitized['store_passwd'];
  return sanitized;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 11000
  );
}

function buildReturnRedirectUrl(
  frontendOrigin: string | undefined,
  params: Record<string, string | undefined>,
): string {
  const base = frontendOrigin ?? 'http://localhost:3000';
  const url = new URL('/dashboard/payments/return', base);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') {
      url.searchParams.set(key, value);
    }
  }
  return url.toString();
}

function wantsJsonResponse(req: Request): boolean {
  const accept = req.headers.accept ?? '';
  return accept.includes('application/json') && !accept.includes('text/html');
}

function sendCallbackOutcome(
  req: Request,
  res: Response,
  frontendOrigin: string | undefined,
  options: {
    statusCode: number;
    outcome: 'success' | 'failed' | 'cancelled' | 'error';
    paymentId?: string;
    requestId?: string;
    tranId?: string;
    reason?: string;
    idempotent?: boolean;
  },
): void {
  if (wantsJsonResponse(req)) {
    res.status(options.statusCode).json({
      outcome: options.outcome,
      ...(options.paymentId ? { paymentId: options.paymentId } : {}),
      ...(options.requestId ? { requestId: options.requestId } : {}),
      ...(options.tranId ? { tranId: options.tranId } : {}),
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.idempotent !== undefined ? { idempotent: options.idempotent } : {}),
    });
    return;
  }

  res.redirect(
    303,
    buildReturnRedirectUrl(frontendOrigin, {
      outcome: options.outcome,
      paymentId: options.paymentId,
      requestId: options.requestId,
      tranId: options.tranId,
      reason: options.reason,
    }),
  );
}

export function toPublicPayment(payment: PaymentLike, request: RequestRef | null = null) {
  return {
    id: String(payment._id),
    collectionRequestId: String(payment.collectionRequestId),
    request,
    amount: payment.amount,
    currency: payment.currency,
    status: payment.status,
    provider: payment.provider ?? null,
    providerPaymentId: payment.providerPaymentId ?? null,
    transactionId: payment.transactionId ?? null,
    validatedAt: payment.validatedAt ?? null,
    failureReason: payment.failureReason ?? null,
    paidAt: payment.paidAt ?? null,
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt,
  };
}

async function loadRequestRefs(
  customerId: Types.ObjectId,
  requestIds: Types.ObjectId[],
): Promise<Map<string, RequestRef>> {
  if (requestIds.length === 0) {
    return new Map();
  }

  const requests = await CollectionRequestModel.find({
    _id: { $in: requestIds },
    // Ownership is re-applied here as well: a payment can only ever be
    // rendered with a request that belongs to the same customer.
    customerId,
  })
    .select('requestNumber status')
    .lean();

  return new Map(
    requests.map((request) => [
      String(request._id),
      {
        id: String(request._id),
        requestNumber: request.requestNumber ?? null,
        status: request.status,
      },
    ]),
  );
}

async function markAttemptFailed(
  payment: PaymentLike,
  failureReason: string,
  gatewayResponse?: Record<string, unknown>,
): Promise<void> {
  await PaymentModel.findOneAndUpdate(
    { _id: payment._id, status: 'PENDING' },
    {
      $set: {
        status: 'FAILED',
        failureReason,
        ...(gatewayResponse ? { gatewayResponse } : {}),
      },
    },
  );

  await CollectionRequestModel.findOneAndUpdate(
    {
      _id: payment.collectionRequestId,
      status: 'AWAITING_PAYMENT',
      paymentStatus: 'PENDING',
    },
    { $set: { paymentStatus: 'FAILED' } },
  );
}

function boundedCallbackReason(value: string | undefined, fallback: string): string {
  const reason = value !== undefined && value.length > 0 ? value : fallback;
  return reason.slice(0, CALLBACK_REASON_MAX_LENGTH);
}

/**
 * Records what a gateway callback claimed without touching the financial
 * state. Callback bodies are unauthenticated and client-controllable, so they
 * are stored as bounded audit data only; a payment changes state exclusively
 * after server-side SSLCommerz validation.
 */
async function recordCallbackAudit(
  paymentId: Types.ObjectId,
  outcome: string,
  reason: string,
  gatewayResponse?: Record<string, unknown>,
): Promise<void> {
  await PaymentModel.findOneAndUpdate(
    { _id: paymentId },
    {
      $set: {
        lastCallbackOutcome: outcome.slice(0, 32),
        lastCallbackReason: reason.slice(0, CALLBACK_REASON_MAX_LENGTH),
        lastCallbackAt: new Date(),
        ...(gatewayResponse !== undefined ? { gatewayResponse } : {}),
      },
    },
  );
}

function verifyValidationPayload(
  payment: PaymentLike,
  payload: CallbackPayload,
  validation: SslcommerzValidationResponse,
  expectedStoreId: string,
): string | null {
  const gatewayStatus = (validation.status ?? '').toUpperCase();
  if (!VALID_GATEWAY_STATUSES.has(gatewayStatus)) {
    return `SSLCommerz validation returned status "${validation.status ?? 'UNKNOWN'}"`;
  }

  if (validation.tran_id !== payment.transactionId) {
    return 'Transaction ID mismatch during server-side validation';
  }

  const rawValidatedAmount =
    validation.currency_type?.toUpperCase() === payment.currency &&
    validation.currency_amount !== undefined
      ? validation.currency_amount
      : validation.amount;
  const validatedAmount = Number(rawValidatedAmount);
  if (!Number.isFinite(validatedAmount) || Math.abs(validatedAmount - payment.amount) >= AMOUNT_EPSILON) {
    return 'Payment amount mismatch during server-side validation';
  }

  const validatedCurrency = (validation.currency ?? validation.currency_type ?? '').toUpperCase();
  if (validatedCurrency !== payment.currency) {
    return `Currency mismatch during server-side validation (expected ${payment.currency})`;
  }

  if (validation.store_id !== undefined && validation.store_id !== expectedStoreId) {
    return 'Merchant store identity mismatch during server-side validation';
  }

  if (payload.store_id !== undefined && payload.store_id !== expectedStoreId) {
    return 'Merchant store identity mismatch in gateway payload';
  }

  if (validation.value_a !== undefined && validation.value_a !== String(payment.collectionRequestId)) {
    return 'Collection request reference mismatch during server-side validation';
  }

  return null;
}

export function createPaymentRouter({
  authDependencies,
  frontendOrigin,
  sslcommerzIntegration,
}: PaymentRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(authDependencies);
  // Starting a gateway session performs an outbound SSLCommerz call and
  // writes a PENDING payment, so it gets a small per-user budget.
  const sessionLimit = createRateLimit({
    windowMs: 60_000,
    max: 20,
    scope: 'payment-session',
    code: 'PAYMENT_RATE_LIMITED',
    message: 'Too many payment attempts. Please wait a moment and try again.',
  });
  // Gateway callbacks are unauthenticated by design (the gateway calls them),
  // so this bucket is IP-keyed and only guards against flooding.
  const callbackLimit = createRateLimit({
    windowMs: 60_000,
    max: 120,
    scope: 'payment-callback',
    code: 'PAYMENT_RATE_LIMITED',
    message: 'Too many payment callbacks. Please wait a moment and try again.',
  });

  router.get('/', authenticate, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const pagination = parsePagination(req.query);
    const filters = listQuerySchema.parse(req.query);
    const query: Record<string, unknown> = { customerId: user._id };
    if (filters.status !== undefined) {
      query['status'] = filters.status;
    }
    if (filters.q !== undefined) {
      const pattern = new RegExp(escapeRegExp(filters.q), 'i');
      query['$or'] = [
        { transactionId: pattern },
        { providerPaymentId: pattern },
        { provider: pattern },
      ];
    }

    const [payments, total] = await Promise.all([
      PaymentModel.find(query)
        .sort(buildSort(filters.sort, filters.order, { createdAt: -1, _id: -1 }))
        .skip(pagination.skip)
        .limit(pagination.limit)
        .lean(),
      PaymentModel.countDocuments(query),
    ]);

    const requestRefs = await loadRequestRefs(
      user._id,
      payments.map((payment) => payment.collectionRequestId),
    );

    res.status(200).json({
      payments: payments.map((payment) =>
        toPublicPayment(
          payment as PaymentLike,
          requestRefs.get(String(payment.collectionRequestId)) ?? null,
        ),
      ),
      pagination: paginationMeta(pagination, total),
    });
  });

  router.get('/:paymentId', authenticate, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const paymentId = objectIdSchema.parse(req.params['paymentId']);
    const payment = await PaymentModel.findOne({
      _id: paymentId,
      customerId: user._id,
    }).lean();

    if (!payment) {
      // Same reasoning as collection requests: do not leak existence.
      throw new AppError('Payment not found', {
        statusCode: 404,
        code: 'PAYMENT_NOT_FOUND',
      });
    }

    const requestRefs = await loadRequestRefs(user._id, [payment.collectionRequestId]);

    res.status(200).json({
      payment: toPublicPayment(
        payment as PaymentLike,
        requestRefs.get(String(payment.collectionRequestId)) ?? null,
      ),
    });
  });

  router.post(
    '/sslcommerz/session',
    authenticate,
    sessionLimit,
    requireRole('CUSTOMER'),
    async (req, res) => {
      const user = req.user;
      if (!user) {
        throw new AppError('Authentication required', {
          statusCode: 401,
          code: 'UNAUTHENTICATED',
        });
      }

      const { collectionRequestId } = createSessionSchema.parse(req.body);
      const config = requireSslcommerzSessionConfig(
        sslcommerzIntegration?.config ?? { isLive: false },
      );

      const request = await CollectionRequestModel.findOne({
        _id: toObjectId(collectionRequestId),
        customerId: user._id,
      });

      if (!request) {
        throw new AppError('Collection request not found', {
          statusCode: 404,
          code: 'COLLECTION_REQUEST_NOT_FOUND',
        });
      }

      if (
        request.paymentStatus === 'PAID' ||
        request.status === 'PAID' ||
        request.status === 'COMPLETED'
      ) {
        throw new AppError('This collection request has already been paid', {
          statusCode: 409,
          code: 'PAYMENT_ALREADY_COMPLETED',
        });
      }

      if (request.status !== 'AWAITING_PAYMENT') {
        throw new AppError(
          'Payment session can only be created for requests in AWAITING_PAYMENT status',
          {
            statusCode: 409,
            code: 'INVALID_REQUEST_STATUS',
          },
        );
      }

      const existingPaid = await PaymentModel.findOne({
        collectionRequestId: request._id,
        status: 'PAID',
      }).lean();
      if (existingPaid) {
        throw new AppError('This collection request already has a verified paid transaction', {
          statusCode: 409,
          code: 'PAYMENT_ALREADY_COMPLETED',
        });
      }

      const amount = roundMoney(request.finalAmount ?? request.estimatedTotal);
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new AppError('Payment amount must be greater than zero', {
          statusCode: 422,
          code: 'INVALID_PAYMENT_AMOUNT',
        });
      }

      const currency = (request.currency || 'BDT').toUpperCase();
      if (currency !== 'BDT') {
        throw new AppError('Only BDT payments are supported', {
          statusCode: 422,
          code: 'UNSUPPORTED_CURRENCY',
        });
      }

      const transactionId = generateTransactionId();
      const idempotencyKey = randomUUID();

      // Persist the PENDING attempt before contacting SSLCommerz so every
      // outbound session initiation has an auditable database record.
      const payment = await PaymentModel.create({
        collectionRequestId: request._id,
        customerId: user._id,
        amount,
        currency,
        status: 'PENDING',
        provider: 'SSLCOMMERZ',
        transactionId,
        idempotencyKey,
      });

      await CollectionRequestModel.findOneAndUpdate(
        {
          _id: request._id,
          status: 'AWAITING_PAYMENT',
          paymentStatus: { $in: ['UNPAID', 'FAILED'] },
        },
        { $set: { paymentStatus: 'PENDING' } },
      );

      const client = resolveSslcommerzClient(sslcommerzIntegration, config);

      let initResponse;
      try {
        initResponse = await client.init({
          total_amount: amount,
          currency,
          tran_id: transactionId,
          success_url: config.successUrl,
          fail_url: config.failUrl,
          cancel_url: config.cancelUrl,
          ipn_url: config.ipnUrl,
          shipping_method: 'NO',
          product_name: `EcoTrash Pickup ${request.requestNumber ?? String(request._id)}`,
          product_category: 'Waste Collection',
          product_profile: 'non-physical-goods',
          cus_name: request.customerSnapshot?.name ?? 'EcoTrash Customer',
          cus_email: request.customerSnapshot?.email ?? 'customer@ecotrash.local',
          cus_add1: request.pickupAddress,
          cus_city: 'Dhaka',
          cus_country: 'Bangladesh',
          cus_phone: request.contactPhone ?? request.customerSnapshot?.phone ?? '01700000000',
          value_a: String(request._id),
          value_b: String(payment._id),
          value_c: String(user._id),
        });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'SSLCommerz session initialization failed';
        await markAttemptFailed(payment as PaymentLike, message);
        throw new AppError('Failed to initialize SSLCommerz payment session', {
          statusCode: 502,
          code: 'PAYMENT_GATEWAY_ERROR',
          cause: error,
        });
      }

      const gatewayUrl =
        typeof initResponse?.GatewayPageURL === 'string' && initResponse.GatewayPageURL.length > 0
          ? initResponse.GatewayPageURL
          : undefined;
      const gatewayStatus =
        typeof initResponse?.status === 'string' ? initResponse.status.toUpperCase() : undefined;

      if (!gatewayUrl || gatewayStatus === 'FAILED') {
        const failureReason =
          (typeof initResponse?.failedreason === 'string' && initResponse.failedreason) ||
          'SSLCommerz did not return a gateway redirect URL';
        await markAttemptFailed(payment as PaymentLike, failureReason);
        throw new AppError(failureReason, {
          statusCode: 502,
          code: 'PAYMENT_GATEWAY_ERROR',
        });
      }

      const updatedPayment = await PaymentModel.findByIdAndUpdate(
        payment._id,
        {
          $set: {
            gatewayUrl,
            ...(typeof initResponse?.sessionkey === 'string' && initResponse.sessionkey
              ? { sessionKey: initResponse.sessionkey }
              : {}),
          },
        },
        { new: true },
      ).lean();

      const requestRef: RequestRef = {
        id: String(request._id),
        requestNumber: request.requestNumber ?? null,
        status: request.status,
      };

      res.status(201).json({
        payment: toPublicPayment((updatedPayment ?? payment) as PaymentLike, requestRef),
        gatewayUrl,
        transactionId,
      });
    },
  );

  async function verifyAndFinalizePayment(rawBody: unknown): Promise<{
    ok: boolean;
    statusCode: number;
    outcome: 'success' | 'failed' | 'error';
    payment?: PaymentLike;
    reason?: string;
    idempotent?: boolean;
  }> {
    const parsed = callbackPayloadSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        outcome: 'error',
        reason: 'Invalid SSLCommerz callback payload',
      };
    }

    const payload = parsed.data;
    const tranId = payload.tran_id;
    const valId = payload.val_id;

    if (!tranId || !valId) {
      return {
        ok: false,
        statusCode: 400,
        outcome: 'error',
        reason: 'Missing tran_id or val_id in SSLCommerz payload',
      };
    }

    const payment = (await PaymentModel.findOne({ transactionId: tranId }).lean()) as
      | PaymentLike
      | null;

    if (!payment) {
      return {
        ok: false,
        statusCode: 404,
        outcome: 'error',
        reason: 'Payment transaction not found',
      };
    }

    if (payment.status === 'PAID') {
      return {
        ok: true,
        statusCode: 200,
        outcome: 'success',
        payment,
        idempotent: true,
      };
    }

    // A payment that was failed earlier (for example by a stale, unverified
    // fail/cancel callback) is NOT terminal: a callback that passes the
    // server-side SSLCommerz validation below reconciles it to PAID.

    if (payload.value_a !== undefined && payload.value_a !== String(payment.collectionRequestId)) {
      const reason = 'Collection request reference mismatch in callback payload';
      await recordCallbackAudit(payment._id, 'payload_mismatch', reason);
      return { ok: false, statusCode: 422, outcome: 'failed', payment, reason };
    }

    if (payload.amount !== undefined) {
      const payloadAmount = Number(payload.amount);
      if (!Number.isFinite(payloadAmount) || Math.abs(payloadAmount - payment.amount) >= AMOUNT_EPSILON) {
        const reason = 'Payment amount mismatch in callback payload';
        await recordCallbackAudit(payment._id, 'payload_mismatch', reason);
        return { ok: false, statusCode: 422, outcome: 'failed', payment, reason };
      }
    }

    const payloadCurrency = (payload.currency ?? payload.currency_type ?? '').toUpperCase();
    if (payloadCurrency && payloadCurrency !== payment.currency) {
      const reason = `Currency mismatch in callback payload (expected ${payment.currency})`;
      await recordCallbackAudit(payment._id, 'payload_mismatch', reason);
      return { ok: false, statusCode: 422, outcome: 'failed', payment, reason };
    }

    const existingPaid = await PaymentModel.findOne({
      collectionRequestId: payment.collectionRequestId,
      status: 'PAID',
      _id: { $ne: payment._id },
    }).lean();
    if (existingPaid) {
      // Never hide a potential double charge by failing this attempt: keep it
      // pending and leave an audit trail for manual reconciliation.
      const reason = 'Collection request has already been paid by another transaction';
      await recordCallbackAudit(payment._id, 'duplicate_paid_request', reason);
      return { ok: false, statusCode: 409, outcome: 'failed', payment, reason };
    }

    const credentials = requireSslcommerzCredentials(
      sslcommerzIntegration?.config ?? { isLive: false },
    );
    const client = resolveSslcommerzClient(sslcommerzIntegration, credentials);

    let validation: SslcommerzValidationResponse;
    try {
      validation = await client.validate({ val_id: valId });
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : 'SSLCommerz validation API request failed';
      return { ok: false, statusCode: 502, outcome: 'error', payment, reason };
    }

    const verificationError = verifyValidationPayload(
      payment,
      payload,
      validation,
      credentials.storeId,
    );
    if (verificationError) {
      await recordCallbackAudit(
        payment._id,
        'validation_failed',
        verificationError,
        sanitizeGatewayResponse(validation),
      );
      return {
        ok: false,
        statusCode: 422,
        outcome: 'failed',
        payment,
        reason: verificationError,
      };
    }

    const now = new Date();
    const bankTranId = validation.bank_tran_id ?? payload.bank_tran_id;
    const cardType = validation.card_type ?? payload.card_type;

    let finalizedPayment: PaymentLike | null = null;
    try {
      // PENDING or an earlier FAILED attempt may be reconciled: the gateway
      // has just confirmed this exact transaction as valid and paid. The
      // unique partial index still guarantees at most one PAID row per request.
      finalizedPayment = (await PaymentModel.findOneAndUpdate(
        { _id: payment._id, status: { $in: ['PENDING', 'FAILED'] } },
        {
          $set: {
            status: 'PAID',
            paidAt: now,
            validatedAt: now,
            validationId: valId,
            providerPaymentId: valId,
            lastCallbackOutcome: 'success',
            lastCallbackReason: 'Payment validated by SSLCommerz',
            lastCallbackAt: now,
            ...(bankTranId ? { bankTransactionId: bankTranId } : {}),
            ...(cardType ? { cardType } : {}),
            gatewayResponse: sanitizeGatewayResponse(validation),
          },
          $unset: { failureReason: 1 },
        },
        { new: true },
      ).lean()) as PaymentLike | null;
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        const reason = 'Duplicate paid transaction for this collection request';
        await recordCallbackAudit(payment._id, 'duplicate_paid_transaction', reason);
        return { ok: false, statusCode: 409, outcome: 'failed', payment, reason };
      }
      throw error;
    }

    if (!finalizedPayment) {
      const reread = (await PaymentModel.findById(payment._id).lean()) as PaymentLike | null;
      if (reread?.status === 'PAID') {
        return {
          ok: true,
          statusCode: 200,
          outcome: 'success',
          payment: reread,
          idempotent: true,
        };
      }
      return {
        ok: false,
        statusCode: 409,
        outcome: 'failed',
        payment,
        reason: 'Payment state changed concurrently',
      };
    }

    await CollectionRequestModel.findOneAndUpdate(
      {
        _id: payment.collectionRequestId,
        status: 'AWAITING_PAYMENT',
        paymentStatus: { $ne: 'PAID' },
      },
      {
        $set: {
          paymentStatus: 'PAID',
          status: 'PAID',
        },
        $push: {
          statusHistory: {
            status: 'PAID',
            changedAt: now,
            note: `Payment confirmed via SSLCommerz (${payment.transactionId ?? tranId})`,
          },
        },
      },
    );

    await Promise.allSettled([
      NotificationModel.create({
        userId: payment.customerId,
        type: 'PAYMENT_PAID',
        title: 'Payment confirmed',
        message: `Your payment of ${payment.amount} ${payment.currency} (${payment.transactionId ?? tranId}) has been verified.`,
        collectionRequestId: payment.collectionRequestId,
        paymentId: payment._id,
      }),
    ]);

    return {
      ok: true,
      statusCode: 200,
      outcome: 'success',
      payment: finalizedPayment,
      idempotent: false,
    };
  }

  async function handleFailOrCancel(
    rawBody: unknown,
    outcome: 'failed' | 'cancelled',
  ): Promise<{
    statusCode: number;
    outcome: 'failed' | 'cancelled';
    paymentId?: string;
    requestId?: string;
    tranId?: string;
    reason?: string;
  }> {
    const parsed = callbackPayloadSchema.safeParse(rawBody ?? {});
    const payload = parsed.success ? parsed.data : {};
    const tranId = payload.tran_id;
    const defaultReason =
      outcome === 'cancelled'
        ? 'Payment cancelled by customer'
        : 'Payment failed at SSLCommerz gateway';
    const failureReason = boundedCallbackReason(payload.error, defaultReason);

    if (!tranId) {
      return { statusCode: 400, outcome, reason: failureReason };
    }

    const payment = await PaymentModel.findOne({ transactionId: tranId }).lean();
    if (!payment) {
      return { statusCode: 404, outcome, tranId, reason: failureReason };
    }

    // These callbacks are unauthenticated and unsigned, so they never change
    // the payment state: a PAID payment must not be downgraded, and a PENDING
    // one must stay reconcilable by a later validated success/IPN callback.
    // The claimed reason is stored as bounded audit data instead.
    await recordCallbackAudit(
      payment._id,
      payment.status === 'PAID'
        ? 'late_fail_after_paid'
        : outcome === 'cancelled'
          ? 'gateway_cancelled'
          : 'gateway_failed',
      failureReason,
    );

    return {
      statusCode: 200,
      outcome,
      paymentId: String(payment._id),
      requestId: String(payment.collectionRequestId),
      tranId,
      reason: failureReason,
    };
  }

  router.post('/sslcommerz/success', callbackLimit, async (req, res) => {
    const result = await verifyAndFinalizePayment(req.body);
    sendCallbackOutcome(req, res, frontendOrigin, {
      statusCode: result.statusCode,
      outcome: result.outcome,
      ...(result.payment ? { paymentId: String(result.payment._id) } : {}),
      ...(result.payment ? { requestId: String(result.payment.collectionRequestId) } : {}),
      ...(result.payment?.transactionId ? { tranId: result.payment.transactionId } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.idempotent !== undefined ? { idempotent: result.idempotent } : {}),
    });
  });

  router.post('/sslcommerz/fail', callbackLimit, async (req, res) => {
    const result = await handleFailOrCancel(req.body, 'failed');
    sendCallbackOutcome(req, res, frontendOrigin, result);
  });

  router.post('/sslcommerz/cancel', callbackLimit, async (req, res) => {
    const result = await handleFailOrCancel(req.body, 'cancelled');
    sendCallbackOutcome(req, res, frontendOrigin, result);
  });

  router.post('/sslcommerz/ipn', callbackLimit, async (req, res) => {
    const result = await verifyAndFinalizePayment(req.body);
    res.status(result.statusCode).json({
      received: result.ok,
      outcome: result.outcome,
      ...(result.payment ? { paymentId: String(result.payment._id) } : {}),
      ...(result.payment ? { requestId: String(result.payment.collectionRequestId) } : {}),
      ...(result.payment ? { status: result.payment.status } : {}),
      ...(result.idempotent !== undefined ? { idempotent: result.idempotent } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
    });
  });

  return router;
}
