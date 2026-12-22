import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { createRateLimit } from '../src/middleware/rate-limit.js';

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
