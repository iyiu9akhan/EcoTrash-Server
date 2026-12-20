import mongoose, { Schema, model } from 'mongoose';
import type { HydratedDocument, Model, Types } from 'mongoose';
import type { BetterAuthUserId } from '../types/auth.js';
import { ROLES, type Role } from '../types/enums.js';

/**
 * Application-side profile linked to a Better Auth user.
 * Better Auth owns identity (name, email, credentials, sessions); this
 * collection only stores app-specific role and assignment data.
 */
export interface UserProfile {
  authUserId: BetterAuthUserId;
  role: Role;
  phone?: string;
  serviceAreaId?: Types.ObjectId;
  recyclingCenterId?: Types.ObjectId;
  /** Validated Cloudinary delivery URL and its public id. */
  profileImage?: string;
  profileImagePublicId?: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type UserProfileDocument = HydratedDocument<UserProfile>;

const userProfileSchema = new Schema<UserProfile>(
  {
    authUserId: {
      type: String,
      required: true,
      trim: true,
      unique: true,
      maxlength: 191,
    },
    role: {
      type: String,
      enum: ROLES,
      required: true,
      default: 'CUSTOMER',
    },
    phone: {
      type: String,
      trim: true,
      match: [/^\+?[1-9]\d{1,14}$/, 'phone must be a valid international phone number'],
    },
    serviceAreaId: { type: Schema.Types.ObjectId, ref: 'ServiceArea' },
    recyclingCenterId: { type: Schema.Types.ObjectId, ref: 'RecyclingCenter' },
    profileImage: { type: String, trim: true, maxlength: 2048 },
    profileImagePublicId: { type: String, trim: true, maxlength: 512 },
    isActive: { type: Boolean, required: true, default: true },
  },
  { timestamps: true, collection: 'user_profiles' },
);

userProfileSchema.index({ role: 1, isActive: 1 });
userProfileSchema.index({ serviceAreaId: 1 });
userProfileSchema.index({ recyclingCenterId: 1, role: 1 });

export const UserProfileModel: Model<UserProfile> =
  (mongoose.models['UserProfile'] as Model<UserProfile> | undefined) ??
  model<UserProfile>('UserProfile', userProfileSchema);
