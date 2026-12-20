/**
 * Exact domain enums from the assignment specification.
 * Keep these values in sync with the database schema and API contracts.
 */

export const ROLES = ['ADMIN', 'OPERATOR', 'CUSTOMER'] as const;
export type Role = (typeof ROLES)[number];

export const REQUEST_STATUSES = [
  'REQUESTED',
  'APPROVED',
  'REJECTED',
  'SCHEDULED',
  'COLLECTED',
  'AWAITING_PAYMENT',
  'PAID',
  'COMPLETED',
  'CANCELLED',
] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

/** Payment status is independent from the collection request status. */
export const PAYMENT_STATUSES = ['UNPAID', 'PENDING', 'PAID', 'FAILED'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/** Customer-selectable pickup windows, interpreted in Asia/Dhaka. */
export const PICKUP_TIME_SLOTS = ['09:00-12:00', '12:00-15:00', '15:00-18:00'] as const;
export type PickupTimeSlot = (typeof PICKUP_TIME_SLOTS)[number];

export const PROCESSING_STATUSES = ['PENDING', 'PROCESSED'] as const;
export type ProcessingStatus = (typeof PROCESSING_STATUSES)[number];

/**
 * The five image use cases. Each purpose has its own allowed roles, MIME
 * types, size limit and Cloudinary folder scope.
 */
export const UPLOAD_PURPOSES = [
  'WASTE_CATEGORY_IMAGE',
  'CUSTOMER_PROFILE_IMAGE',
  'OPERATOR_PROFILE_IMAGE',
  'WASTE_ITEM_IMAGE',
  'COLLECTION_PROOF_IMAGE',
] as const;
export type UploadPurpose = (typeof UPLOAD_PURPOSES)[number];

export const UPLOAD_INTENT_STATUSES = ['PENDING', 'COMPLETED'] as const;
export type UploadIntentStatus = (typeof UPLOAD_INTENT_STATUSES)[number];
