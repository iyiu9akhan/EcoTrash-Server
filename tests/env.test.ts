import { describe, expect, it } from 'vitest';
import { EnvValidationError, loadEnv, resolveTrustProxy } from '../src/config/env.js';

const validEnv = {
  FRONTEND_ORIGIN: 'http://localhost:3000',
  MONGODB_URI: 'mongodb://localhost:27017/ecotrash',
  BETTER_AUTH_SECRET: 'test-secret-value-that-is-at-least-32-chars',
  BETTER_AUTH_URL: 'http://localhost:5000',
  JWT_ISSUER: 'http://localhost:5000',
  JWT_AUDIENCE: 'ecotrash-api',
} satisfies NodeJS.ProcessEnv;

describe('loadEnv', () => {
  it('applies defaults for optional values', () => {
    const env = loadEnv({ ...validEnv });

    expect(env.NODE_ENV).toBe('development');
    expect(env.PORT).toBe(5000);
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.JWT_EXPIRES_IN).toBe('15m');
  });

  it('normalizes the frontend origin to its origin form', () => {
    const env = loadEnv({ ...validEnv, FRONTEND_ORIGIN: 'http://localhost:3000/' });

    expect(env.FRONTEND_ORIGIN).toBe('http://localhost:3000');
  });

  it('coerces the port to a number', () => {
    const env = loadEnv({ ...validEnv, PORT: '8080' });

    expect(env.PORT).toBe(8080);
  });

  it('fails fast when required variables are missing', () => {
    expect(() => loadEnv({})).toThrowError(EnvValidationError);
    expect(() => loadEnv({})).toThrowError(/FRONTEND_ORIGIN/);
    expect(() => loadEnv({})).toThrowError(/MONGODB_URI/);
  });

  it('rejects an invalid MongoDB connection string', () => {
    expect(() => loadEnv({ ...validEnv, MONGODB_URI: 'http://localhost:27017' })).toThrowError(
      /MONGODB_URI/,
    );
  });

  it('rejects a frontend origin with a path', () => {
    expect(() =>
      loadEnv({ ...validEnv, FRONTEND_ORIGIN: 'http://localhost:5173/app' }),
    ).toThrowError(/FRONTEND_ORIGIN/);
  });

  it('rejects a port outside the valid range', () => {
    expect(() => loadEnv({ ...validEnv, PORT: '70000' })).toThrowError(/PORT/);
  });

  it('requires https origins in production', () => {
    expect(() => loadEnv({ ...validEnv, NODE_ENV: 'production' })).toThrowError(
      /FRONTEND_ORIGIN/,
    );

    expect(() =>
      loadEnv({
        ...validEnv,
        NODE_ENV: 'production',
        FRONTEND_ORIGIN: 'https://ecotrash-client.vercel.app',
      }),
    ).toThrowError(/BETTER_AUTH_URL/);

    expect(() =>
      loadEnv({
        ...validEnv,
        NODE_ENV: 'production',
        FRONTEND_ORIGIN: 'https://ecotrash-client.vercel.app',
        BETTER_AUTH_URL: 'https://ecotrash-server.vercel.app',
      }),
    ).not.toThrow();
  });

  it('trusts no proxy in development but one hop in production by default', () => {
    expect(resolveTrustProxy(loadEnv({ ...validEnv }))).toBe(false);
    expect(
      resolveTrustProxy(
        loadEnv({
          ...validEnv,
          NODE_ENV: 'production',
          FRONTEND_ORIGIN: 'https://ecotrash-client.vercel.app',
          BETTER_AUTH_URL: 'https://ecotrash-server.vercel.app',
        }),
      ),
    ).toBe(1);
  });

  it('parses TRUST_PROXY overrides for boolean, hop count and named ranges', () => {
    expect(loadEnv({ ...validEnv, TRUST_PROXY: 'false' }).TRUST_PROXY).toBe(false);
    expect(loadEnv({ ...validEnv, TRUST_PROXY: 'true' }).TRUST_PROXY).toBe(true);
    expect(loadEnv({ ...validEnv, TRUST_PROXY: '2' }).TRUST_PROXY).toBe(2);
    expect(loadEnv({ ...validEnv, TRUST_PROXY: 'loopback' }).TRUST_PROXY).toBe('loopback');
    expect(
      loadEnv({ ...validEnv, TRUST_PROXY: '10.0.0.0/8,172.16.0.0/12' }).TRUST_PROXY,
    ).toBe('10.0.0.0/8,172.16.0.0/12');
    expect(loadEnv({ ...validEnv, TRUST_PROXY: '' }).TRUST_PROXY).toBeUndefined();

    expect(
      resolveTrustProxy(
        loadEnv({
          ...validEnv,
          NODE_ENV: 'production',
          FRONTEND_ORIGIN: 'https://ecotrash-client.vercel.app',
          BETTER_AUTH_URL: 'https://ecotrash-server.vercel.app',
          TRUST_PROXY: 'false',
        }),
      ),
    ).toBe(false);
  });

  it('defaults the Cloudinary folder root and upload TTL', () => {
    const env = loadEnv({ ...validEnv });

    expect(env.CLOUDINARY_FOLDER_ROOT).toBe('ecotrash');
    expect(env.CLOUDINARY_UPLOAD_TTL_SECONDS).toBe(300);
    expect(env.CLOUDINARY_CLOUD_NAME).toBeUndefined();
  });

  it('requires all three Cloudinary credentials together', () => {
    expect(() =>
      loadEnv({ ...validEnv, CLOUDINARY_CLOUD_NAME: 'demo' }),
    ).toThrowError(/CLOUDINARY_API_KEY/);

    expect(() =>
      loadEnv({
        ...validEnv,
        CLOUDINARY_CLOUD_NAME: 'demo',
        CLOUDINARY_API_KEY: 'key',
        CLOUDINARY_API_SECRET: 'secret',
      }),
    ).not.toThrow();
  });

  it('keeps SSLCommerz settings optional at startup and parses SSLCOMMERZ_STORE_IS_LIVE', () => {
    const base = loadEnv({ ...validEnv });
    expect(base.SSLCOMMERZ_STORE_IS_LIVE).toBe(false);
    expect(base.SSLCOMMERZ_STORE_ID).toBeUndefined();
    expect(base.SSLCOMMERZ_SUCCESS_URL).toBeUndefined();

    const sandbox = loadEnv({
      ...validEnv,
      SSLCOMMERZ_STORE_ID: 'store_123',
      SSLCOMMERZ_STORE_PASS: 'pass_123',
      SSLCOMMERZ_STORE_IS_LIVE: 'false',
      SSLCOMMERZ_SUCCESS_URL: 'https://tunnel.example/api/payments/sslcommerz/success',
      SSLCOMMERZ_FAIL_URL: 'https://tunnel.example/api/payments/sslcommerz/fail',
      SSLCOMMERZ_CANCEL_URL: 'https://tunnel.example/api/payments/sslcommerz/cancel',
      SSLCOMMERZ_IPN_URL: 'https://tunnel.example/api/payments/sslcommerz/ipn',
    });

    expect(sandbox.SSLCOMMERZ_STORE_IS_LIVE).toBe(false);
    expect(sandbox.SSLCOMMERZ_SUCCESS_URL).toBe(
      'https://tunnel.example/api/payments/sslcommerz/success',
    );
  });

  it('requires SSLCOMMERZ_STORE_ID and SSLCOMMERZ_STORE_PASS together', () => {
    expect(() =>
      loadEnv({ ...validEnv, SSLCOMMERZ_STORE_ID: 'store_123' }),
    ).toThrowError(/SSLCOMMERZ_STORE_PASS/);
  });

  it('rejects invalid SSLCommerz callback URLs', () => {
    expect(() =>
      loadEnv({ ...validEnv, SSLCOMMERZ_IPN_URL: 'not-a-url' }),
    ).toThrowError(/SSLCOMMERZ_IPN_URL/);
  });
});
