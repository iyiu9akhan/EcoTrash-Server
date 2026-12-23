import mongoose, { Schema, model } from 'mongoose';
import type { HydratedDocument, Model, Types } from 'mongoose';
import {
  PAYMENT_STATUSES,
  PICKUP_TIME_SLOTS,
  PROCESSING_STATUSES,
  REQUEST_STATUSES,
  type PaymentStatus,
  type PickupTimeSlot,
  type ProcessingStatus,
  type RequestStatus,
} from '../types/enums.js';

/**
 * Immutable snapshot of a waste category at request time.
 * Pricing/name changes in WasteCategory never rewrite historical requests.
 * Identity fields are marked immutable; only processing fields may change.
 */
export interface CollectionRequestItem {
  categoryId: Types.ObjectId;
  categoryName: string;
  unitPriceAtRequest: number;
  estimatedWeightKg: number;
  actualWeightKg?: number;
  description?: string;
  wasteImage?: string;
  wasteImagePublicId?: string;
  recyclableWeightKg?: number;
  nonRecyclableWeightKg?: number;
  recyclingCenterId?: Types.ObjectId;
  processingNotes?: string;
  processingStatus: ProcessingStatus;
}

/** Append-only lifecycle trail rendered as the request timeline. */
export interface CollectionRequestStatusEvent {
  status: RequestStatus;
  changedAt: Date;
  note?: string;
}

/**
 * ADMIN approval to exceed the actual-vs-estimated weight guardrail during
 * collection. Recorded on the request so the operator capture and the billing
 * adjustment stay auditable.
 */
export interface WeightOverride {
  approvedBy: Types.ObjectId;
  approvedAt: Date;
  reason: string;
}

/**
 * Customer identity at submission time. The auth identity can change later
 * (name, email, phone), so the request keeps its own immutable copy.
 */
export interface CustomerSnapshot {
  profileId: Types.ObjectId;
  authUserId: string;
  name?: string;
  email?: string;
  phone?: string;
}

export interface CollectionRequest {
  /** Human-readable unique reference, allocated by the server. */
  requestNumber?: string;
  customerId: Types.ObjectId;
  customerSnapshot?: CustomerSnapshot;
  serviceAreaId: Types.ObjectId;
  pickupAddress: string;
  contactPhone?: string;
  status: RequestStatus;
  /** Independent from `status`; kept in sync by schema validation. */
  paymentStatus: PaymentStatus;
  items: CollectionRequestItem[];
  preferredDate?: Date;
  preferredTimeSlot?: PickupTimeSlot;
  instructions?: string;
  /** OPERATOR assigned by an ADMIN during review. */
  operatorId?: Types.ObjectId;
  operatorAssignedAt?: Date;
  approvedAt?: Date;
  rejectedAt?: Date;
  rejectionReason?: string;
  /** Saved-price estimate in BDT, always recalculated by the server. */
  estimatedTotal: number;
  /** Final fee assessed after collection, when available. */
  finalAmount?: number;
  currency: string;
  scheduledAt?: Date;
  collectedAt?: Date;
  proofImage?: string;
  proofImagePublicId?: string;
  collectionNotes?: string;
  recyclingCenterId?: Types.ObjectId;
  weightOverride?: WeightOverride;
  statusHistory: CollectionRequestStatusEvent[];
  cancelledAt?: Date;
  cancellationReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

export type CollectionRequestDocument = HydratedDocument<CollectionRequest>;

const collectionRequestItemSchema = new Schema<CollectionRequestItem>(
  {
    categoryId: {
      type: Schema.Types.ObjectId,
      ref: 'WasteCategory',
      required: true,
      immutable: true,
    },
    categoryName: { type: String, required: true, trim: true, maxlength: 120, immutable: true },
    unitPriceAtRequest: { type: Number, required: true, min: 0, immutable: true },
    estimatedWeightKg: { type: Number, required: true, min: 0, immutable: true },
    actualWeightKg: { type: Number, min: 0 },
    description: { type: String, trim: true, maxlength: 500, immutable: true },
    wasteImage: { type: String, trim: true, maxlength: 2048, immutable: true },
    wasteImagePublicId: { type: String, trim: true, maxlength: 512, immutable: true },
    recyclableWeightKg: { type: Number, min: 0 },
    nonRecyclableWeightKg: { type: Number, min: 0 },
    recyclingCenterId: { type: Schema.Types.ObjectId, ref: 'RecyclingCenter' },
    processingNotes: { type: String, trim: true, maxlength: 1000 },
    processingStatus: {
      type: String,
      enum: PROCESSING_STATUSES,
      required: true,
      default: 'PENDING',
    },
  },
  { versionKey: false },
);

const statusEventSchema = new Schema<CollectionRequestStatusEvent>(
  {
    status: { type: String, enum: REQUEST_STATUSES, required: true },
    changedAt: { type: Date, required: true },
    note: { type: String, trim: true, maxlength: 500 },
  },
  { _id: false, versionKey: false },
);

const weightOverrideSchema = new Schema<WeightOverride>(
  {
    approvedBy: { type: Schema.Types.ObjectId, ref: 'UserProfile', required: true },
    approvedAt: { type: Date, required: true },
    reason: { type: String, required: true, trim: true, maxlength: 500 },
  },
  { _id: false, versionKey: false },
);

const customerSnapshotSchema = new Schema<CustomerSnapshot>(
  {
    profileId: { type: Schema.Types.ObjectId, ref: 'UserProfile', required: true },
    authUserId: { type: String, required: true, trim: true, maxlength: 191 },
    name: { type: String, trim: true, maxlength: 120 },
    email: { type: String, trim: true, maxlength: 191 },
    phone: { type: String, trim: true, maxlength: 20 },
  },
  { _id: false, versionKey: false },
);

const collectionRequestSchema = new Schema<CollectionRequest>(
  {
    requestNumber: { type: String, trim: true, uppercase: true, maxlength: 32 },
    customerId: { type: Schema.Types.ObjectId, ref: 'UserProfile', required: true },
    customerSnapshot: { type: customerSnapshotSchema },
    serviceAreaId: { type: Schema.Types.ObjectId, ref: 'ServiceArea', required: true },
    pickupAddress: { type: String, required: true, trim: true, maxlength: 500 },
    contactPhone: {
      type: String,
      trim: true,
      match: [/^\+?[1-9]\d{1,14}$/, 'contactPhone must be a valid international phone number'],
    },
    status: {
      type: String,
      enum: REQUEST_STATUSES,
      required: true,
      default: 'REQUESTED',
    },
    paymentStatus: {
      type: String,
      enum: PAYMENT_STATUSES,
      required: true,
      default: 'UNPAID',
    },
    items: {
      type: [collectionRequestItemSchema],
      required: true,
      validate: [
        {
          validator: (items: CollectionRequestItem[]) => items.length > 0,
          message: 'At least one item is required',
        },
        {
          validator: (items: CollectionRequestItem[]) =>
            items.every(
              (item) =>
                item.actualWeightKg === undefined ||
                (item.recyclableWeightKg ?? 0) + (item.nonRecyclableWeightKg ?? 0) <=
                  item.actualWeightKg,
            ),
          message:
            'Recyclable plus non-recyclable weight cannot exceed the actual weight of an item',
        },
      ],
    },
    preferredDate: Date,
    preferredTimeSlot: { type: String, enum: PICKUP_TIME_SLOTS },
    instructions: { type: String, trim: true, maxlength: 1000 },
    operatorId: { type: Schema.Types.ObjectId, ref: 'UserProfile' },
    operatorAssignedAt: Date,
    approvedAt: Date,
    rejectedAt: Date,
    rejectionReason: { type: String, trim: true, maxlength: 500 },
    estimatedTotal: { type: Number, min: 0, default: 0 },
    finalAmount: { type: Number, min: 0 },
    currency: {
      type: String,
      uppercase: true,
      trim: true,
      default: 'BDT',
      match: [/^[A-Z]{3}$/, 'currency must be a 3-letter ISO 4217 code'],
    },
    scheduledAt: Date,
    collectedAt: Date,
    proofImage: { type: String, trim: true, maxlength: 2048 },
    proofImagePublicId: { type: String, trim: true, maxlength: 512 },
    collectionNotes: { type: String, trim: true, maxlength: 2000 },
    recyclingCenterId: { type: Schema.Types.ObjectId, ref: 'RecyclingCenter' },
    weightOverride: weightOverrideSchema,
    statusHistory: { type: [statusEventSchema], default: [] },
    cancelledAt: Date,
    cancellationReason: { type: String, trim: true, maxlength: 500 },
  },
  { timestamps: true, collection: 'collection_requests' },
);

collectionRequestSchema.pre('validate', function validateLifecycleFields() {
  if ((this.status === 'PAID' || this.status === 'COMPLETED') && this.paymentStatus !== 'PAID') {
    this.invalidate(
      'paymentStatus',
      'paymentStatus must be PAID when the request status is PAID or COMPLETED',
    );
  }

  if (this.status === 'SCHEDULED' && this.scheduledAt === undefined) {
    this.invalidate('scheduledAt', 'scheduledAt is required when the request is SCHEDULED');
  }

  if (this.status === 'COMPLETED' && this.collectedAt === undefined) {
    this.invalidate('collectedAt', 'collectedAt is required when the request is COMPLETED');
  }

  // A collection can legitimately happen before or after the planned slot, so
  // the actual timestamp wins once collection is recorded. The comparison only
  // guards the contradictory pre-collection state of a SCHEDULED request.
  if (
    this.status === 'SCHEDULED' &&
    this.scheduledAt !== undefined &&
    this.collectedAt !== undefined &&
    this.collectedAt < this.scheduledAt
  ) {
    this.invalidate('collectedAt', 'collectedAt cannot be earlier than scheduledAt');
  }
});

collectionRequestSchema.index({ customerId: 1, createdAt: -1 });
collectionRequestSchema.index({ customerId: 1, status: 1, createdAt: -1 });
collectionRequestSchema.index({ status: 1, createdAt: -1 });
collectionRequestSchema.index({ paymentStatus: 1 });
collectionRequestSchema.index({ recyclingCenterId: 1, status: 1 });
collectionRequestSchema.index({ serviceAreaId: 1, status: 1, createdAt: -1 });
collectionRequestSchema.index({ operatorId: 1, status: 1, createdAt: -1 });
collectionRequestSchema.index({ 'items.categoryId': 1 });
// Sparse so pre-Phase-08 documents without a request number remain valid.
collectionRequestSchema.index({ requestNumber: 1 }, { unique: true, sparse: true });

export const CollectionRequestModel: Model<CollectionRequest> =
  (mongoose.models['CollectionRequest'] as Model<CollectionRequest> | undefined) ??
  model<CollectionRequest>('CollectionRequest', collectionRequestSchema);
