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
  /** Namespace for this limiter, so routes never share a bucket in a shared store. */
  scope?: string;
  /** Per-route store override (tests, or a route that needs its own bucket space). */
  store?: RateLimitStore;
}

export interface RateLimitResult {
  /** Requests seen in the current window, including this one. */
  count: number;
  /** Epoch milliseconds when the window resets. */
  resetAt: number;
}

/**
 * Fixed-window counter backend. The in-memory implementation is synchronous;
 * a shared store (MongoDB, Redis, ...) may return a promise.
 */
export interface RateLimitStore {
  hit(key: string, windowMs: number, now: number): RateLimitResult | Promise<RateLimitResult>;
}

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const CLEANUP_THRESHOLD = 5_000;

/**
 * Per-process store. It is the safe default, but on serverless deployments
 * every instance has its own map, so limits only hold per warm instance.
 */
export class MemoryRateLimitStore implements RateLimitStore {
  private readonly hits = new Map<string, RateLimitEntry>();
  private readonly cleanupThreshold: number;

  constructor(cleanupThreshold = CLEANUP_THRESHOLD) {
    this.cleanupThreshold = cleanupThreshold;
  }

  hit(key: string, windowMs: number, current: number): RateLimitResult {
    if (this.hits.size >= this.cleanupThreshold) {
      for (const [bucketKey, entry] of this.hits) {
        if (entry.resetAt <= current) {
          this.hits.delete(bucketKey);
        }
      }
    }

    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= current) {
      const created = { count: 1, resetAt: current + windowMs };
      this.hits.set(key, created);
      return { ...created };
    }

    entry.count += 1;
    return { ...entry };
  }
}

const memoryStore = new MemoryRateLimitStore();
let sharedStore: RateLimitStore | undefined;

/**
 * Installs the process-wide store. Called at startup with the MongoDB TTL
 * store when RATE_LIMIT_STORE=mongo; leaving it unset keeps the in-memory one.
 */
export function configureRateLimitStore(store: RateLimitStore | undefined): void {
  sharedStore = store;
}

export function getRateLimitStore(): RateLimitStore {
  return sharedStore ?? memoryStore;
}

function isPromiseLike(value: unknown): value is Promise<RateLimitResult> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

export function defaultRateLimitKey(req: Request): string {
  if (req.user) {
    return `user:${String(req.user._id)}`;
  }
  return `ip:${req.ip ?? req.socket.remoteAddress ?? 'unknown'}`;
}

/**
 * Small fixed-window limiter. Buckets are keyed per authenticated user (or IP
 * for unauthenticated callers); the counter backend is pluggable so a shared
 * store can be used when the deployment runs more than one instance.
 */
export function createRateLimit({
  windowMs,
  max,
  code = 'RATE_LIMITED',
  message = 'Too many requests. Please wait a moment and try again.',
  now = Date.now,
  key = defaultRateLimitKey,
  scope = 'default',
  store: storeOverride,
}: RateLimitOptions): RequestHandler {
  // Without a configured shared store every limiter keeps its own counters,
  // which preserves the historical per-route isolation.
  const localStore = new MemoryRateLimitStore();

  return (req, res, next) => {
    const current = now();
    const bucketKey = `${scope}:${key(req)}`;
    const store = storeOverride ?? sharedStore ?? localStore;

    const applyResult = (result: RateLimitResult): void => {
      if (result.count > max) {
        const retryAfterSeconds = Math.max(1, Math.ceil((result.resetAt - current) / 1000));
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

      next();
    };

    try {
      const result = store.hit(bucketKey, windowMs, current);
      if (isPromiseLike(result)) {
        result.then(applyResult).catch(next);
      } else {
        applyResult(result);
      }
    } catch (error) {
      next(error);
    }
  };
}
