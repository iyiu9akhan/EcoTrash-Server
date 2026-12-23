import type { NextFunction, Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  configureRateLimitStore,
  createRateLimit,
  type RateLimitStore,
} from '../src/middleware/rate-limit.js';
import {
  createMongoRateLimitStore,
  useMongoRateLimitStore,
} from '../src/middleware/mongo-rate-limit-store.js';

function invoke(
  handler: ReturnType<typeof createRateLimit>,
  ip: string,
): { setHeader: ReturnType<typeof vi.fn>; error: unknown } {
  const req = { ip, socket: { remoteAddress: ip }, headers: {} } as unknown as Request;
  const setHeader = vi.fn();
  const res = { setHeader } as unknown as Response;
  let error: unknown;

  const next: NextFunction = (cause?: unknown) => {
    error = cause;
  };

  handler(req, res, next);
  return { setHeader, error };
}

describe('createRateLimit', () => {
  it('allows requests up to the limit and then blocks with 429 details', () => {
    let now = 1_000;
    const handler = createRateLimit({ windowMs: 60_000, max: 2, now: () => now });

    expect(invoke(handler, '10.0.0.1').error).toBeUndefined();
    expect(invoke(handler, '10.0.0.1').error).toBeUndefined();

    const blocked = invoke(handler, '10.0.0.1');
    expect(blocked.error).toMatchObject({
      statusCode: 429,
      code: 'RATE_LIMITED',
      details: { retryAfterSeconds: 60 },
    });
    expect(blocked.setHeader).toHaveBeenCalledWith('Retry-After', '60');
  });

  it('keeps independent buckets per key', () => {
    const handler = createRateLimit({ windowMs: 60_000, max: 1 });

    expect(invoke(handler, '10.0.0.1').error).toBeUndefined();
    expect(invoke(handler, '10.0.0.2').error).toBeUndefined();
    expect(invoke(handler, '10.0.0.1').error).toBeDefined();
  });

  it('starts a fresh window after the previous one expires', () => {
    let now = 0;
    const handler = createRateLimit({ windowMs: 1_000, max: 1, now: () => now });

    expect(invoke(handler, '10.0.0.1').error).toBeUndefined();
    expect(invoke(handler, '10.0.0.1').error).toBeDefined();

    now = 1_000;
    expect(invoke(handler, '10.0.0.1').error).toBeUndefined();
  });
});

async function invokeAsync(
  handler: ReturnType<typeof createRateLimit>,
  ip: string,
): Promise<{ setHeader: ReturnType<typeof vi.fn>; error: unknown }> {
  const req = { ip, socket: { remoteAddress: ip }, headers: {} } as unknown as Request;
  const setHeader = vi.fn();
  const res = { setHeader } as unknown as Response;
  let error: unknown;

  handler(req, res, ((cause?: unknown) => {
    error = cause;
  }) as NextFunction);

  await new Promise((resolve) => setTimeout(resolve, 0));
  return { setHeader, error };
}

describe('shared rate-limit stores', () => {
  afterEach(() => {
    configureRateLimitStore(undefined);
  });

  it('supports an asynchronous shared store', async () => {
    const counts = new Map<string, number>();
    const store: RateLimitStore = {
      async hit(key) {
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        return { count, resetAt: 60_000 };
      },
    };
    const handler = createRateLimit({ windowMs: 60_000, max: 2, now: () => 0, store });

    expect((await invokeAsync(handler, '10.0.0.1')).error).toBeUndefined();
    expect((await invokeAsync(handler, '10.0.0.1')).error).toBeUndefined();
    const blocked = await invokeAsync(handler, '10.0.0.1');

    expect(blocked.error).toMatchObject({
      statusCode: 429,
      details: { retryAfterSeconds: 60 },
    });
  });

  it('wires a MongoDB TTL collection as the shared store', async () => {
    const findOneAndUpdate = vi.fn(async () => ({
      _id: 'ip:1',
      count: 3,
      resetAt: new Date(60_000),
    }));
    const store = createMongoRateLimitStore({ findOneAndUpdate } as never);

    const result = await store.hit('ip:1', 60_000, 1_000);

    expect(result).toEqual({ count: 3, resetAt: 60_000 });
    expect(findOneAndUpdate).toHaveBeenCalledWith({ _id: 'ip:1' }, expect.any(Array), {
      upsert: true,
      returnDocument: 'after',
    });

    const createIndex = vi.fn(async () => 'resetAt_1');
    const collection = vi.fn(() => ({ createIndex }));
    await useMongoRateLimitStore({ collection } as never);

    expect(collection).toHaveBeenCalledWith('rate_limit_buckets');
    expect(createIndex).toHaveBeenCalledWith({ resetAt: 1 }, { expireAfterSeconds: 0 });
  });
});
