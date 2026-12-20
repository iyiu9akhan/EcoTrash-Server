import mongoose, { Schema, model } from 'mongoose';
import type { HydratedDocument, Model, Types } from 'mongoose';
import {
  UPLOAD_INTENT_STATUSES,
  UPLOAD_PURPOSES,
  type UploadIntentStatus,
  type UploadPurpose,
} from '../types/enums.js';

/**
 * One server-authorized Cloudinary upload. The server chooses the folder,
 * public id, allowed formats and size limit before signing. The document is
 * marked COMPLETED only after Cloudinary's metadata has been validated.
 */
export interface UploadIntent {
  ownerId: Types.ObjectId;
  purpose: UploadPurpose;
  status: UploadIntentStatus;
  folder: string;
  assetId: string;
  publicId: string;
  mimeType: string;
  maxBytes: number;
  /** Optional resource the validated asset will be attached to. */
  targetId?: Types.ObjectId;
  itemIndex?: number;
  secureUrl?: string;
  format?: string;
  bytes?: number;
  expiresAt: Date;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export type UploadIntentDocument = HydratedDocument<UploadIntent>;

const uploadIntentSchema = new Schema<UploadIntent>(
  {
    ownerId: { type: Schema.Types.ObjectId, ref: 'UserProfile', required: true },
    purpose: { type: String, enum: UPLOAD_PURPOSES, required: true },
    status: {
      type: String,
      enum: UPLOAD_INTENT_STATUSES,
      required: true,
      default: 'PENDING',
    },
    folder: { type: String, required: true, trim: true, maxlength: 512 },
    assetId: { type: String, required: true, trim: true, maxlength: 191 },
    publicId: { type: String, required: true, trim: true, maxlength: 512, unique: true },
    mimeType: { type: String, required: true, trim: true, maxlength: 120 },
    maxBytes: { type: Number, required: true, min: 1 },
    targetId: { type: Schema.Types.ObjectId },
    itemIndex: { type: Number, min: 0 },
    secureUrl: { type: String, trim: true, maxlength: 2048 },
    format: { type: String, trim: true, maxlength: 20 },
    bytes: { type: Number, min: 1 },
    expiresAt: { type: Date, required: true },
    completedAt: Date,
  },
  { timestamps: true, collection: 'upload_intents' },
);

uploadIntentSchema.index({ ownerId: 1, status: 1, expiresAt: 1 });
uploadIntentSchema.index({ ownerId: 1, purpose: 1, status: 1 });

export const UploadIntentModel: Model<UploadIntent> =
  (mongoose.models['UploadIntent'] as Model<UploadIntent> | undefined) ??
  model<UploadIntent>('UploadIntent', uploadIntentSchema);
