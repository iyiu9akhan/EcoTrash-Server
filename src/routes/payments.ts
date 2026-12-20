import { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import { requireAuth, type AuthDependencies } from '../middleware/auth.js';
import { CollectionRequestModel } from '../models/collection-request.js';
import { PaymentModel } from '../models/payment.js';
import type { Payment } from '../models/payment.js';
import { PAYMENT_STATUSES } from '../types/enums.js';
import { objectIdSchema, paginationMeta, parsePagination } from '../utils/validation.js';

export interface PaymentRouterOptions {
  authDependencies: AuthDependencies;
}

type PaymentLike = Payment & { _id: Types.ObjectId };

interface RequestRef {
  id: string;
  requestNumber: string | null;
  status: string;
}

const listQuerySchema = z.object({
  status: z.enum(PAYMENT_STATUSES).optional(),
});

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

export function createPaymentRouter({ authDependencies }: PaymentRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(authDependencies);

  router.get('/', authenticate, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const pagination = parsePagination(req.query);
    const { status } = listQuerySchema.parse(req.query);
    const query: Record<string, unknown> = { customerId: user._id };
    if (status !== undefined) {
      query['status'] = status;
    }

    const [payments, total] = await Promise.all([
      PaymentModel.find(query)
        .sort({ createdAt: -1, _id: -1 })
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

  return router;
}
