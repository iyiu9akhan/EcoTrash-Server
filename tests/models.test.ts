import mongoose, { Types } from 'mongoose';
import { describe, expect, it } from 'vitest';
import { CollectionRequestModel } from '../src/models/collection-request.js';
import { NotificationModel } from '../src/models/notification.js';
import { PaymentModel } from '../src/models/payment.js';
import { UserProfileModel } from '../src/models/user-profile.js';
import { WasteCategoryModel } from '../src/models/waste-category.js';
import {
  PAYMENT_STATUSES,
  PROCESSING_STATUSES,
  REQUEST_STATUSES,
  ROLES,
} from '../src/types/enums.js';

const requestBase = {
  customerId: new Types.ObjectId(),
  serviceAreaId: new Types.ObjectId(),
  pickupAddress: '1 Main Street',
};

const validItem = {
  categoryId: new Types.ObjectId(),
  categoryName: 'Plastic',
  unitPriceAtRequest: 0.5,
  estimatedWeightKg: 2,
};

async function validationErrors(document: {
  validate: () => Promise<void>;
}): Promise<Record<string, unknown>> {
  try {
    await document.validate();
    return {};
  } catch (error) {
    if (error instanceof mongoose.Error.ValidationError) {
      return error.errors;
    }
    throw error;
  }
}

describe('domain enums', () => {
  it('matches the specification exactly', () => {
    expect(ROLES).toEqual(['ADMIN', 'OPERATOR', 'CUSTOMER']);
    expect(REQUEST_STATUSES).toEqual([
      'REQUESTED',
      'APPROVED',
      'REJECTED',
      'SCHEDULED',
      'COLLECTED',
      'AWAITING_PAYMENT',
      'PAID',
      'COMPLETED',
      'CANCELLED',
    ]);
    expect(PAYMENT_STATUSES).toEqual(['UNPAID', 'PENDING', 'PAID', 'FAILED']);
    expect(PROCESSING_STATUSES).toEqual(['PENDING', 'PROCESSED']);
  });
});

describe('WasteCategory model', () => {
  it('requires an image', async () => {
    const category = new WasteCategoryModel({ name: 'Plastic', pricePerKg: 1 });

    expect((await validationErrors(category))['image']).toBeDefined();
  });

  it('rejects a negative price', async () => {
    const category = new WasteCategoryModel({
      name: 'Plastic',
      image: '/images/plastic.png',
      pricePerKg: -1,
    });

    expect((await validationErrors(category))['pricePerKg']).toBeDefined();
  });
});

describe('UserProfile linkage model', () => {
  it('requires a Better Auth user id and defaults to CUSTOMER', async () => {
    expect((await validationErrors(new UserProfileModel({})))['authUserId']).toBeDefined();
    expect(new UserProfileModel({ authUserId: 'auth_user_1' }).role).toBe('CUSTOMER');
  });
});

describe('CollectionRequest model', () => {
  it('requires at least one item snapshot', async () => {
    const request = new CollectionRequestModel({ ...requestBase, items: [] });

    expect((await validationErrors(request))['items']).toBeDefined();
  });

  it('defaults the item processing status to PENDING', () => {
    const request = new CollectionRequestModel({ ...requestBase, items: [validItem] });

    expect(request.items[0]?.processingStatus).toBe('PENDING');
  });

  it('rejects processed item weights above the actual weight', async () => {
    const request = new CollectionRequestModel({
      ...requestBase,
      items: [
        {
          ...validItem,
          actualWeightKg: 1,
          recyclableWeightKg: 0.8,
          nonRecyclableWeightKg: 0.5,
        },
      ],
    });

    expect((await validationErrors(request))['items']).toBeDefined();
  });

  it('keeps payment status consistent with a PAID request status', async () => {
    const request = new CollectionRequestModel({
      ...requestBase,
      status: 'PAID',
      paymentStatus: 'UNPAID',
      items: [validItem],
    });

    await expect(request.validate()).rejects.toThrow(/paymentStatus must be PAID/);
  });

  it('requires a scheduled date when the request is SCHEDULED', async () => {
    const request = new CollectionRequestModel({
      ...requestBase,
      status: 'SCHEDULED',
      items: [validItem],
    });

    await expect(request.validate()).rejects.toThrow(/scheduledAt/);
  });

  it('defaults the saved price, currency and status trail', () => {
    const request = new CollectionRequestModel({ ...requestBase, items: [validItem] });

    expect(request.estimatedTotal).toBe(0);
    expect(request.currency).toBe('BDT');
    expect(request.statusHistory).toEqual([]);
    expect(request.paymentStatus).toBe('UNPAID');
    expect(request.status).toBe('REQUESTED');
  });

  it('rejects an unknown preferred pickup slot', async () => {
    const request = new CollectionRequestModel({
      ...requestBase,
      preferredTimeSlot: 'midnight',
      items: [validItem],
    });

    expect((await validationErrors(request))['preferredTimeSlot']).toBeDefined();
  });
});

describe('Payment model', () => {
  it('requires a positive amount', async () => {
    const payment = new PaymentModel({
      collectionRequestId: new Types.ObjectId(),
      customerId: new Types.ObjectId(),
      amount: 0,
    });

    expect((await validationErrors(payment))['amount']).toBeDefined();
  });

  it('requires paidAt when the status is PAID', async () => {
    const payment = new PaymentModel({
      collectionRequestId: new Types.ObjectId(),
      customerId: new Types.ObjectId(),
      amount: 10,
      status: 'PAID',
    });

    await expect(payment.validate()).rejects.toThrow(/paidAt/);
  });

  it('requires a failure reason when the status is FAILED', async () => {
    const payment = new PaymentModel({
      collectionRequestId: new Types.ObjectId(),
      customerId: new Types.ObjectId(),
      amount: 10,
      status: 'FAILED',
    });

    await expect(payment.validate()).rejects.toThrow(/failureReason/);
  });
});

describe('Notification model', () => {
  it('stamps readAt for read notifications', async () => {
    const notification = new NotificationModel({
      userId: new Types.ObjectId(),
      type: 'SYSTEM',
      title: 'Welcome',
      message: 'Your account is ready.',
      isRead: true,
    });

    await notification.validate();

    expect(notification.readAt).toBeInstanceOf(Date);
  });

  it('rejects readAt on an unread notification', async () => {
    const notification = new NotificationModel({
      userId: new Types.ObjectId(),
      type: 'SYSTEM',
      title: 'Welcome',
      message: 'Your account is ready.',
      isRead: false,
      readAt: new Date(),
    });

    await expect(notification.validate()).rejects.toThrow(/readAt/);
  });
});
