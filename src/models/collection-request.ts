import mongoose, { Schema, model } from 'mongoose';
import type { HydratedDocument, Model, Types } from 'mongoose';
import {
  PAYMENT_STATUSES,
  PROCESSING_STATUSES,
  REQUEST_STATUSES,
  type PaymentStatus,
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

export interface CollectionRequest {
  customerId: Types.ObjectId;
  serviceAreaId: Types.ObjectId;
  pickupAddress: string;
  contactPhone?: string;
  status: RequestStatus;
  /** Independent from `status`; kept in sync by schema validation. */
  paymentStatus: PaymentStatus;
  items: CollectionRequestItem[];
  scheduledAt?: Date;
  collectedAt?: Date;
  proofImage?: string;
  proofImagePublicId?: string;
  collectionNotes?: string;
  recyclingCenterId?: Types.ObjectId;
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

const collectionRequestSchema = new Schema<CollectionRequest>(
  {
    customerId: { type: Schema.Types.ObjectId, ref: 'UserProfile', required: true },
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
    scheduledAt: Date,
    collectedAt: Date,
    proofImage: { type: String, trim: true, maxlength: 2048 },
    proofImagePublicId: { type: String, trim: true, maxlength: 512 },
    collectionNotes: { type: String, trim: true, maxlength: 2000 },
    recyclingCenterId: { type: Schema.Types.ObjectId, ref: 'RecyclingCenter' },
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

  if (
    this.scheduledAt !== undefined &&
    this.collectedAt !== undefined &&
    this.collectedAt < this.scheduledAt
  ) {
    this.invalidate('collectedAt', 'collectedAt cannot be earlier than scheduledAt');
  }
});

collectionRequestSchema.index({ customerId: 1, createdAt: -1 });
collectionRequestSchema.index({ status: 1, createdAt: -1 });
collectionRequestSchema.index({ paymentStatus: 1 });
collectionRequestSchema.index({ recyclingCenterId: 1, status: 1 });
collectionRequestSchema.index({ serviceAreaId: 1, status: 1, createdAt: -1 });
collectionRequestSchema.index({ 'items.categoryId': 1 });

export const CollectionRequestModel: Model<CollectionRequest> =
  (mongoose.models['CollectionRequest'] as Model<CollectionRequest> | undefined) ??
  model<CollectionRequest>('CollectionRequest', collectionRequestSchema);
