import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { request as httpRequest } from 'node:http';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  AUTH_BODY_LIMIT_BYTES,
  configureTrustProxy,
  createApp,
  enforceAuthBodyLimit,
  noStoreAuthToken,
} from '../src/app.js';
import type { Auth } from '../src/auth/better-auth.js';
import { createLogger } from '../src/utils/logger.js';

const FRONTEND_ORIGIN = 'http://localhost:3000';

const app = createApp({
  frontendOrigin: FRONTEND_ORIGIN,
  logger: createLogger('silent'),
});

describe('health endpoints', () => {
  it('returns 200 from the liveness endpoint', async () => {
    const response = await request(app).get('/health');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'ok' });
  });

  it('returns 503 from readiness while the database is disconnected', async () => {
    const response = await request(app).get('/ready');

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      status: 'unavailable',
      checks: { database: 'down', databaseState: 'disconnected' },
    });
  });
});

describe('security headers', () => {
  it('applies helmet headers to API responses', async () => {
    const response = await request(app).get('/health');

    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(response.headers['content-security-policy']).toBeDefined();
    expect(response.headers['cross-origin-resource-policy']).toBe('cross-origin');
  });
});

describe('CORS', () => {
  it('allows the configured frontend origin', async () => {
    const response = await request(app).get('/health').set('Origin', FRONTEND_ORIGIN);

    expect(response.headers['access-control-allow-origin']).toBe(FRONTEND_ORIGIN);
  });

  it('answers preflight requests from the configured origin', async () => {
    const response = await request(app)
      .options('/health')
      .set('Origin', FRONTEND_ORIGIN)
      .set('Access-Control-Request-Method', 'GET');

    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(FRONTEND_ORIGIN);
  });

  it('does not send CORS headers to other origins', async () => {
    const response = await request(app).get('/health').set('Origin', 'http://evil.example');

    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('trust proxy', () => {
  function ipApp(setting: boolean | number | string) {
    const app = express();
    configureTrustProxy(app, setting);
    app.get('/ip', (req, res) => {
      res.json({ ip: req.ip, ips: req.ips });
    });
    return app;
  }

  it('uses X-Forwarded-For for the client IP when trust proxy is enabled', async () => {
    const response = await request(ipApp(1))
      .get('/ip')
      .set('X-Forwarded-For', '203.0.113.9');

    expect(response.body).toMatchObject({ ip: '203.0.113.9', ips: ['203.0.113.9'] });
  });

  it('ignores X-Forwarded-For when trust proxy is disabled', async () => {
    const response = await request(ipApp(false))
      .get('/ip')
      .set('X-Forwarded-For', '203.0.113.9');

    expect(response.body.ip).not.toBe('203.0.113.9');
    expect(response.body.ips).toEqual([]);
  });

  it('applies the configured setting to the real app factory', () => {
    const app = createApp({
      frontendOrigin: FRONTEND_ORIGIN,
      logger: createLogger('silent'),
      trustProxy: 1,
    });

    expect(app.get('trust proxy')).toBe(1);
  });
});

describe('error handling', () => {
  it('returns a JSON 404 for unknown routes', async () => {
    const response = await request(app).get('/missing');

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
  });

  it('returns a JSON 400 for malformed JSON bodies', async () => {
    const response = await request(app)
      .post('/health')
      .set('Content-Type', 'application/json')
      .send('{ "broken": ');

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: { code: 'BAD_REQUEST' },
    });
  });

  it('rejects oversized Better Auth bodies before they reach the auth handler', () => {
    const run = (contentLength?: string, transferEncoding?: string): unknown => {
      const headers: Record<string, string> = {};
      if (contentLength !== undefined) headers['content-length'] = contentLength;
      if (transferEncoding !== undefined) headers['transfer-encoding'] = transferEncoding;
      const req = { headers } as unknown as Request;
      let error: unknown;
      enforceAuthBodyLimit()(
        req,
        {} as Response,
        ((cause?: unknown) => {
          error = cause;
        }) as NextFunction,
      );
      return error;
    };

    expect(run(undefined)).toBeUndefined();
    expect(run(String(AUTH_BODY_LIMIT_BYTES))).toBeUndefined();
    expect(run(String(AUTH_BODY_LIMIT_BYTES + 1))).toMatchObject({
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
    });
    // A chunked body has no trustworthy length, so it is refused instead.
    expect(run(undefined, 'chunked')).toMatchObject({
      statusCode: 411,
      code: 'LENGTH_REQUIRED',
    });
  });

  it('marks the auth token response as no-store', () => {
    const headers: Record<string, string> = {};
    const res = {
      setHeader: (key: string, value: string) => {
        headers[key] = value;
      },
    } as unknown as Response;
    let nextCalled = false;

    noStoreAuthToken({ path: '/token' } as Request, res, (() => {
      nextCalled = true;
    }) as NextFunction);

    expect(nextCalled).toBe(true);
    expect(headers['Cache-Control']).toBe('no-store');
    expect(headers['Pragma']).toBe('no-cache');
  });

  it('answers /api/auth with 413 when the declared body exceeds 1 MB', async () => {
    const authApp = createApp({
      frontendOrigin: FRONTEND_ORIGIN,
      logger: createLogger('silent'),
      authIntegration: {
        auth: {} as Auth,
        verifyToken: async () => null,
      },
    });
    const server = authApp.listen(0);

    try {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('Expected an ephemeral TCP port');
      }

      let pending: ReturnType<typeof httpRequest> | undefined;
      const response = await new Promise<{ status: number; body: string }>(
        (resolve, reject) => {
          pending = httpRequest(
            {
              host: '127.0.0.1',
              port: address.port,
              path: '/api/auth/sign-in/email',
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'content-length': String(AUTH_BODY_LIMIT_BYTES + 1),
              },
            },
            (res) => {
              let body = '';
              res.setEncoding('utf8');
              res.on('data', (chunk: string) => {
                body += chunk;
              });
              res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
            },
          );
          pending.on('error', reject);
          // Headers plus a partial body: the guard answers from the header and
          // never waits for the declared payload.
          pending.write('{}');
        },
      );

      expect(response.status).toBe(413);
      expect(JSON.parse(response.body)).toMatchObject({
        error: { code: 'PAYLOAD_TOO_LARGE' },
      });
      pending?.destroy();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
