import { describe, expect, it } from 'vitest';
import { trustedOriginsFor } from '../src/auth/better-auth.js';
import type { Env } from '../src/config/env.js';

const productionOrigins = {
  FRONTEND_ORIGIN: 'https://ecotrash-client.vercel.app',
  BETTER_AUTH_URL: 'https://ecotrash-server.vercel.app',
};

describe('trustedOriginsFor', () => {
  it('never trusts localhost in production', () => {
    const origins = trustedOriginsFor({ ...productionOrigins, NODE_ENV: 'production' } as Env);

    expect(origins).toEqual([
      'https://ecotrash-client.vercel.app',
      'https://ecotrash-server.vercel.app',
    ]);
    expect(origins.some((origin) => origin.includes('localhost'))).toBe(false);
  });

  it('adds localhost only for development', () => {
    const origins = trustedOriginsFor({ ...productionOrigins, NODE_ENV: 'development' } as Env);

    expect(origins).toContain('https://ecotrash-client.vercel.app');
    expect(origins).toContain('http://localhost:3000');
    expect(origins).toContain('http://localhost:5000');
  });
});
