import { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import { requireAuth, type AuthDependencies } from '../middleware/auth.js';
import { NotificationModel } from '../models/notification.js';
import {
  booleanQuerySchema,
  objectIdSchema,
  paginationMeta,
  parsePagination,
  toObjectId,
} from '../utils/validation.js';

export interface NotificationRouterOptions {
  authDependencies: AuthDependencies;
}

export interface NotificationLike {
  _id: Types.ObjectId;
  type: string;
  title: string;
  message: string;
  isRead: boolean;
  readAt?: Date | null;
  collectionRequestId?: Types.ObjectId | null;
  paymentId?: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Public shape: the owning userId is never serialized. */
export function toPublicNotification(notification: NotificationLike) {
  return {
    id: String(notification._id),
    type: notification.type,
    title: notification.title,
    message: notification.message,
    isRead: notification.isRead,
    readAt: notification.readAt ?? null,
    collectionRequestId: notification.collectionRequestId
      ? String(notification.collectionRequestId)
      : null,
    paymentId: notification.paymentId ? String(notification.paymentId) : null,
    createdAt: notification.createdAt,
    updatedAt: notification.updatedAt,
  };
}

const listQuerySchema = z.object({
  isRead: booleanQuerySchema.optional(),
  type: z.string().trim().max(50).optional(),
});

export function createNotificationRouter({
  authDependencies,
}: NotificationRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(authDependencies);

  /** Every read is owner-scoped from the authenticated profile, never query input. */
  router.get('/', authenticate, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const pagination = parsePagination(req.query);
    const filters = listQuerySchema.parse(req.query);
    const query: Record<string, unknown> = { userId: user._id };

    if (filters.isRead !== undefined) {
      query['isRead'] = filters.isRead;
    }
    if (filters.type !== undefined) {
      query['type'] = filters.type;
    }

    const [notifications, total, unreadCount] = await Promise.all([
      NotificationModel.find(query)
        .sort({ createdAt: -1, _id: -1 })
        .skip(pagination.skip)
        .limit(pagination.limit)
        .lean(),
      NotificationModel.countDocuments(query),
      NotificationModel.countDocuments({ userId: user._id, isRead: false }),
    ]);

    res.status(200).json({
      notifications: notifications.map((notification) =>
        toPublicNotification(notification as NotificationLike),
      ),
      pagination: paginationMeta(pagination, total),
      unreadCount,
    });
  });

  router.patch('/read-all', authenticate, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const now = new Date();
    const result = await NotificationModel.updateMany(
      { userId: user._id, isRead: false },
      { $set: { isRead: true, readAt: now } },
    );

    res.status(200).json({ updated: result.modifiedCount, unreadCount: 0 });
  });

  router.patch('/:notificationId/read', authenticate, async (req, res) => {
    const user = req.user;
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        code: 'UNAUTHENTICATED',
      });
    }

    const notificationId = objectIdSchema.parse(req.params['notificationId']);
    const now = new Date();

    // The owner filter is part of the atomic update: another user's id can
    // never be read or marked, and is answered with 404 instead of 403.
    const updated = await NotificationModel.findOneAndUpdate(
      { _id: toObjectId(notificationId), userId: user._id },
      { $set: { isRead: true, readAt: now } },
      { returnDocument: 'after', runValidators: true },
    ).lean();

    if (!updated) {
      throw new AppError('Notification not found', {
        statusCode: 404,
        code: 'NOTIFICATION_NOT_FOUND',
      });
    }

    res.status(200).json({
      notification: toPublicNotification(updated as NotificationLike),
    });
  });

  return router;
}
