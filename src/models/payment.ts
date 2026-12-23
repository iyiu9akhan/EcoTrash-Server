import mongoose, { Schema, model } from 'mongoose';
import type { HydratedDocument, Model, Types } from 'mongoose';
import { PAYMENT_STATUSES, type PaymentStatus } from '../types/enums.js';

export interface Payment {
  collectionRequestId: Types.ObjectId;
  customerId: Types.ObjectId;
  amount: number;
  currency: string;
  status: PaymentStatus;
  provider?: string;
  providerPaymentId?: string;
  transactionId?: string;
  idempotencyKey?: string;
  sessionKey?: string;
  gatewayUrl?: string;
  bankTransactionId?: string;
  validationId?: string;
  cardType?: string;
  validatedAt?: Date;
  gatewayResponse?: Record<string, unknown>;
  failureReason?: string;
  /** Audit trail of the latest gateway callback, even when it changed nothing. */
  lastCallbackOutcome?: string;
  lastCallbackReason?: string;
  lastCallbackAt?: Date;
  paidAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export type PaymentDocument = HydratedDocument<Payment>;

const paymentSchema = new Schema<Payment>(
  {
    collectionRequestId: {
      type: Schema.Types.ObjectId,
      ref: 'CollectionRequest',
      required: true,
    },
    customerId: { type: Schema.Types.ObjectId, ref: 'UserProfile', required: true },
    amount: {
      type: Number,
      required: true,
      min: [0.01, 'amount must be greater than zero'],
    },
    currency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      default: 'BDT',
      match: [/^[A-Z]{3}$/, 'currency must be a 3-letter ISO 4217 code'],
    },
    status: {
      type: String,
      enum: PAYMENT_STATUSES,
      required: true,
      default: 'UNPAID',
    },
    provider: { type: String, trim: true, maxlength: 80 },
    providerPaymentId: { type: String, trim: true, maxlength: 191 },
    transactionId: { type: String, trim: true, maxlength: 64 },
    idempotencyKey: { type: String, trim: true, maxlength: 128 },
    sessionKey: { type: String, trim: true, maxlength: 191 },
    gatewayUrl: { type: String, trim: true, maxlength: 2048 },
    bankTransactionId: { type: String, trim: true, maxlength: 191 },
    validationId: { type: String, trim: true, maxlength: 191 },
    cardType: { type: String, trim: true, maxlength: 120 },
    validatedAt: Date,
    gatewayResponse: { type: Schema.Types.Mixed },
    failureReason: { type: String, trim: true, maxlength: 1000 },
    lastCallbackOutcome: { type: String, trim: true, maxlength: 32 },
    lastCallbackReason: { type: String, trim: true, maxlength: 1000 },
    lastCallbackAt: Date,
    paidAt: Date,
  },
  { timestamps: true, collection: 'payments' },
);

paymentSchema.pre('validate', function validatePaymentFields() {
  if (this.status === 'PAID' && this.paidAt === undefined) {
    this.invalidate('paidAt', 'paidAt is required when the payment status is PAID');
  }

  if (this.status !== 'PAID' && this.paidAt !== undefined) {
    this.invalidate('paidAt', 'paidAt can only be set when the payment status is PAID');
  }

  if (this.status === 'FAILED' && this.failureReason === undefined) {
    this.invalidate('failureReason', 'failureReason is required when the payment status is FAILED');
  }
});

paymentSchema.index({ collectionRequestId: 1, status: 1 });
paymentSchema.index({ customerId: 1, createdAt: -1 });
// Monthly revenue analytics only read verified successful payments.
paymentSchema.index({ status: 1, paidAt: -1 });
paymentSchema.index(
  { providerPaymentId: 1 },
  { unique: true, partialFilterExpression: { providerPaymentId: { $type: 'string' } } },
);
paymentSchema.index(
  { transactionId: 1 },
  { unique: true, partialFilterExpression: { transactionId: { $type: 'string' } } },
);
paymentSchema.index(
  { idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
);
// Guarantees at most one verified PAID payment per collection request.
paymentSchema.index(
  { collectionRequestId: 1 },
  { unique: true, partialFilterExpression: { status: 'PAID' } },
);

export const PaymentModel: Model<Payment> =
  (mongoose.models['Payment'] as Model<Payment> | undefined) ?? model<Payment>('Payment', paymentSchema);
