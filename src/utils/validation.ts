import { Types } from 'mongoose';
import { z } from 'zod';

/** A MongoDB ObjectId supplied as a 24-character hex string. */
export const objectIdSchema = z
  .string()
  .trim()
  .regex(/^[a-f\d]{24}$/i, 'must be a 24-character ObjectId');

/**
 * Pagination is clamped rather than rejected: a page below 1 becomes 1 and a
 * limit outside 1..100 is capped, which is what the API documentation
 * promises. Non-numeric values still fail validation.
 */
export const paginationSchema = z.object({
  page: z.coerce.number().int().default(1),
  limit: z.coerce.number().int().default(20),
});

export const MAX_PAGE_LIMIT = 100;

export interface Pagination {
  page: number;
  limit: number;
  skip: number;
}

export function parsePagination(query: unknown): Pagination {
  const parsed = paginationSchema.parse(query ?? {});
  const page = Math.max(1, parsed.page);
  const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, parsed.limit));
  return { page, limit, skip: (page - 1) * limit };
}

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  pages: number;
}

export function paginationMeta(pagination: Pagination, total: number): PaginationMeta {
  return {
    page: pagination.page,
    limit: pagination.limit,
    total,
    pages: total === 0 ? 0 : Math.ceil(total / pagination.limit),
  };
}

export function toObjectId(value: string): Types.ObjectId {
  return new Types.ObjectId(value);
}

/** Query-string booleans accept true/false and 1/0. */
export const booleanQuerySchema = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

/** Allowlisted sort direction shared by admin list endpoints. */
export const sortOrderSchema = z.enum(['asc', 'desc']).default('desc');

/**
 * Builds a Mongo sort object for an allowlisted field. Callers validate the
 * field name with their own enum before passing it here, and the fallback is
 * used when no explicit sort was requested.
 */
export function buildSort(
  field: string | undefined,
  order: 'asc' | 'desc',
  fallback: Record<string, 1 | -1>,
): Record<string, 1 | -1> {
  if (field === undefined) {
    return fallback;
  }

  const direction: 1 | -1 = order === 'asc' ? 1 : -1;
  return { [field]: direction, _id: direction };
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Normalizes Bangladeshi local/prefix-less phone numbers (`01XXXXXXXXX` or
 * `8801XXXXXXXXX`) to E.164 (`+8801XXXXXXXXX`). Leaves other inputs stripped of
 * common formatting separators so international E.164 numbers still validate.
 */
export function normalizeBangladeshPhone(value: string): string {
  const stripped = value.trim().replace(/[\s\-()]/g, '');
  if (!stripped) {
    return '';
  }
  if (/^01\d{9}$/.test(stripped)) {
    return `+880${stripped.slice(1)}`;
  }
  if (/^8801\d{9}$/.test(stripped)) {
    return `+${stripped}`;
  }
  return stripped;
}

export const internationalPhoneSchema = z
  .string()
  .transform(normalizeBangladeshPhone)
  .refine(
    (value) => /^\+?[1-9]\d{1,14}$/.test(value),
    'must be a valid international phone number (e.g. +8801700000000 or 01700000000)',
  );
