import { describe, expect, it } from 'vitest';
import { EnvValidationError, loadEnv } from '../src/config/env.js';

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
});
