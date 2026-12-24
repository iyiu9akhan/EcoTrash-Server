import mongoose, { Schema, model } from 'mongoose';
import type { HydratedDocument, Model } from 'mongoose';

export interface WasteCategory {
  name: string;
  description?: string;
  /** Optional free-text list of accepted item examples shown on the public catalogue. */
  acceptedExamples?: string;
  image: string;
  imagePublicId?: string;
  pricePerKg: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type WasteCategoryDocument = HydratedDocument<WasteCategory>;

const wasteCategorySchema = new Schema<WasteCategory>(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      unique: true,
      maxlength: 120,
    },
    description: { type: String, trim: true, maxlength: 2000 },
    acceptedExamples: { type: String, trim: true, maxlength: 2000 },
    image: {
      type: String,
      required: [true, 'image is required'],
      trim: true,
      maxlength: 2048,
    },
    imagePublicId: { type: String, trim: true, maxlength: 512 },
    pricePerKg: {
      type: Number,
      required: true,
      min: [0, 'pricePerKg cannot be negative'],
      max: [1_000_000, 'pricePerKg is unreasonably high'],
    },
    isActive: { type: Boolean, required: true, default: true },
  },
  { timestamps: true, collection: 'waste_categories' },
);

wasteCategorySchema.index({ isActive: 1, name: 1 });

export const WasteCategoryModel: Model<WasteCategory> =
  (mongoose.models['WasteCategory'] as Model<WasteCategory> | undefined) ??
  model<WasteCategory>('WasteCategory', wasteCategorySchema);
