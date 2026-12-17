import { describe, expect, it } from 'vitest';
import { EnvValidationError, loadEnv } from '../src/config/env.js';

const validEnv = {
  FRONTEND_ORIGIN: 'http://localhost:5173',
  MONGODB_URI: 'mongodb://localhost:27017/ecotrash',
} satisfies NodeJS.ProcessEnv;

describe('loadEnv', () => {
  it('applies defaults for optional values', () => {
    const env = loadEnv({ ...validEnv });

    expect(env.NODE_ENV).toBe('development');
    expect(env.PORT).toBe(3000);
    expect(env.LOG_LEVEL).toBe('info');
  });

  it('normalizes the frontend origin to its origin form', () => {
    const env = loadEnv({ ...validEnv, FRONTEND_ORIGIN: 'http://localhost:5173/' });

    expect(env.FRONTEND_ORIGIN).toBe('http://localhost:5173');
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
});
