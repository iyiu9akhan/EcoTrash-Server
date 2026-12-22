import mongoose, { Schema, model } from 'mongoose';
import type { HydratedDocument, Model, Types } from 'mongoose';

export interface Notification {
  userId: Types.ObjectId;
  type: string;
  title: string;
  message: string;
  isRead: boolean;
  readAt?: Date;
  collectionRequestId?: Types.ObjectId;
  paymentId?: Types.ObjectId;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export type NotificationDocument = HydratedDocument<Notification>;

const notificationSchema = new Schema<Notification>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'UserProfile', required: true },
    type: { type: String, required: true, trim: true, maxlength: 50 },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    message: { type: String, required: true, trim: true, maxlength: 2000 },
    isRead: { type: Boolean, required: true, default: false },
    readAt: Date,
    collectionRequestId: { type: Schema.Types.ObjectId, ref: 'CollectionRequest' },
    paymentId: { type: Schema.Types.ObjectId, ref: 'Payment' },
    metadata: { type: Schema.Types.Mixed },
  },
  { timestamps: true, collection: 'notifications' },
);

notificationSchema.pre('validate', function validateReadState() {
  if (this.isRead && this.readAt === undefined) {
    this.readAt = new Date();
  }

  if (!this.isRead && this.readAt !== undefined) {
    this.invalidate('readAt', 'readAt can only be set for a read notification');
  }
});

notificationSchema.index({ userId: 1, isRead: 1, createdAt: -1 });
notificationSchema.index({ userId: 1, createdAt: -1 });
notificationSchema.index({ collectionRequestId: 1 });

export const NotificationModel: Model<Notification> =
  (mongoose.models['Notification'] as Model<Notification> | undefined) ??
  model<Notification>('Notification', notificationSchema);
