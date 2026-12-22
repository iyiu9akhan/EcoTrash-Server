import type { Request, RequestHandler } from 'express';
import { AppError } from '../errors/app-error.js';

export interface RateLimitOptions {
  windowMs: number;
  max: number;
  code?: string;
  message?: string;
  /** Injectable clock so tests can exercise the window deterministically. */
  now?: () => number;
  /** Custom bucket key; defaults to the authenticated user or client IP. */
  key?: (req: Request) => string;
}

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const CLEANUP_THRESHOLD = 5_000;

export function defaultRateLimitKey(req: Request): string {
  if (req.user) {
    return `user:${String(req.user._id)}`;
  }
  return `ip:${req.ip ?? req.socket.remoteAddress ?? 'unknown'}`;
}

/**
 * Small in-memory fixed-window limiter. Buckets are keyed per authenticated
 * user (or IP for unauthenticated callers) and expired entries are pruned so
 * the map cannot grow without bound.
 */
export function createRateLimit({
  windowMs,
  max,
  code = 'RATE_LIMITED',
  message = 'Too many requests. Please wait a moment and try again.',
  now = Date.now,
  key = defaultRateLimitKey,
}: RateLimitOptions): RequestHandler {
  const hits = new Map<string, RateLimitEntry>();

  return (req, res, next) => {
    const current = now();

    if (hits.size >= CLEANUP_THRESHOLD) {
      for (const [bucketKey, entry] of hits) {
        if (entry.resetAt <= current) {
          hits.delete(bucketKey);
        }
      }
    }

    const bucketKey = key(req);
    const entry = hits.get(bucketKey);

    if (!entry || entry.resetAt <= current) {
      hits.set(bucketKey, { count: 1, resetAt: current + windowMs });
      next();
      return;
    }

    if (entry.count >= max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - current) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      next(
        new AppError(message, {
          statusCode: 429,
          code,
          details: { retryAfterSeconds },
        }),
      );
      return;
    }

    entry.count += 1;
    next();
  };
}
