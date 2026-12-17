import mongoose, { Schema, model } from 'mongoose';
import type { HydratedDocument, Model, Types } from 'mongoose';

export interface RecyclingCenter {
  name: string;
  code: string;
  serviceAreaId: Types.ObjectId;
  address: string;
  contactPhone?: string;
  contactEmail?: string;
  capacityKgPerDay?: number;
  acceptedCategoryIds: Types.ObjectId[];
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type RecyclingCenterDocument = HydratedDocument<RecyclingCenter>;

const recyclingCenterSchema = new Schema<RecyclingCenter>(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 160,
    },
    code: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      unique: true,
      maxlength: 32,
      match: [/^[A-Z0-9][A-Z0-9_-]*$/, 'code may only contain letters, digits, "_" and "-"'],
    },
    serviceAreaId: {
      type: Schema.Types.ObjectId,
      ref: 'ServiceArea',
      required: true,
    },
    address: {
      type: String,
      required: true,
      trim: true,
      maxlength: 500,
    },
    contactPhone: {
      type: String,
      trim: true,
      match: [/^\+?[1-9]\d{1,14}$/, 'contactPhone must be a valid international phone number'],
    },
    contactEmail: {
      type: String,
      trim: true,
      lowercase: true,
      maxlength: 254,
      match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'contactEmail must be a valid email address'],
    },
    capacityKgPerDay: {
      type: Number,
      min: [0, 'capacityKgPerDay cannot be negative'],
    },
    acceptedCategoryIds: {
      type: [{ type: Schema.Types.ObjectId, ref: 'WasteCategory' }],
      default: [],
    },
    isActive: { type: Boolean, required: true, default: true },
  },
  { timestamps: true, collection: 'recycling_centers' },
);

recyclingCenterSchema.index({ serviceAreaId: 1, isActive: 1 });
recyclingCenterSchema.index({ acceptedCategoryIds: 1 });

export const RecyclingCenterModel: Model<RecyclingCenter> =
  (mongoose.models['RecyclingCenter'] as Model<RecyclingCenter> | undefined) ??
  model<RecyclingCenter>('RecyclingCenter', recyclingCenterSchema);