import mongoose, { Schema, model } from 'mongoose';
import type { HydratedDocument, Model } from 'mongoose';

export interface ServiceArea {
  name: string;
  code: string;
  /** City/district label; optional so pre-existing areas keep working. */
  city?: string;
  description?: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type ServiceAreaDocument = HydratedDocument<ServiceArea>;

const serviceAreaSchema = new Schema<ServiceArea>(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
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
    city: { type: String, trim: true, maxlength: 120 },
    description: { type: String, trim: true, maxlength: 1000 },
    isActive: { type: Boolean, required: true, default: true },
  },
  { timestamps: true, collection: 'service_areas' },
);

serviceAreaSchema.index({ isActive: 1, name: 1 });

export const ServiceAreaModel: Model<ServiceArea> =
  (mongoose.models['ServiceArea'] as Model<ServiceArea> | undefined) ??
  model<ServiceArea>('ServiceArea', serviceAreaSchema);
