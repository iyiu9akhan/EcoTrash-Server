import { createServer } from 'node:http';
import type { Server } from 'node:http';
import express from 'express';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createJwtVerifier } from '../src/auth/token-verifier.js';
import { createErrorHandler } from '../src/middleware/error-handler.js';
import { requireAuth, requireRole } from '../src/middleware/auth.js';
import { UserProfileModel } from '../src/models/user-profile.js';
import type { VerifiedTokenPayload } from '../src/types/auth.js';
import { createLogger } from '../src/utils/logger.js';

const ISSUER = 'http://localhost:5000';
const AUDIENCE = 'ecotrash-api';
const KEY_ID = 'test-key';

describe('JWT verifier', () => {
  let jwksServer: Server;
  let privateKey: CryptoKey;
  let baseUrl: string;
  let verifyToken: ReturnType<typeof createJwtVerifier>;

  async function signToken(
    overrides: { issuer?: string; audience?: string; kid?: string; expired?: boolean } = {},
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = overrides.expired ? now - 10 : now + 300;

    return new SignJWT({ email: 'customer@example.com' })
      .setProtectedHeader({ alg: 'EdDSA', kid: overrides.kid ?? KEY_ID })
      .setIssuer(overrides.issuer ?? ISSUER)
      .setAudience(overrides.audience ?? AUDIENCE)
      .setSubject('auth_user_1')
      .setIssuedAt(now)
      .setExpirationTime(expiresAt)
      .sign(privateKey);
  }

  beforeAll(async () => {
    const keyPair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
    privateKey = keyPair.privateKey;
    const publicJwk = { ...(await exportJWK(keyPair.publicKey)), kid: KEY_ID, alg: 'EdDSA', use: 'sig' };

    jwksServer = createServer((req, res) => {
      if (req.url === '/api/auth/jwks') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ keys: [publicJwk] }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolve) => {
      jwksServer.listen(0, '127.0.0.1', resolve);
    });

    const address = jwksServer.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind the JWKS test server');
    }

    baseUrl = `http://127.0.0.1:${address.port}`;
    verifyToken = createJwtVerifier({ betterAuthUrl: baseUrl, issuer: ISSUER, audience: AUDIENCE });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      jwksServer.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it('accepts a token signed by the published key', async () => {
    const payload = await verifyToken(await signToken());

    expect(payload?.sub).toBe('auth_user_1');
  });

  it('rejects a token with the wrong issuer', async () => {
    expect(await verifyToken(await signToken({ issuer: 'http://evil.example' }))).toBeNull();
  });

  it('rejects a token with the wrong audience', async () => {
    expect(await verifyToken(await signToken({ audience: 'other-api' }))).toBeNull();
  });

  it('rejects an expired token', async () => {
    expect(await verifyToken(await signToken({ expired: true }))).toBeNull();
  });

  it('rejects a token whose kid is not in the JWKS', async () => {
    expect(await verifyToken(await signToken({ kid: 'unknown-key' }))).toBeNull();
  });
});

describe('requireAuth and requireRole', () => {
  const customer = new UserProfileModel({
    authUserId: 'auth_customer',
    role: 'CUSTOMER',
    isActive: true,
  });
  const admin = new UserProfileModel({
    authUserId: 'auth_admin',
    role: 'ADMIN',
    isActive: true,
  });
  const disabledAdmin = new UserProfileModel({
    authUserId: 'auth_disabled',
    role: 'ADMIN',
    isActive: false,
  });

  const profiles = new Map([
    [customer.authUserId, customer],
    [admin.authUserId, admin],
    [disabledAdmin.authUserId, disabledAdmin],
  ]);

  const app = express();
  app.use(
    express.json(),
  );
  app.get(
    '/protected',
    requireAuth({
      // The token claims ADMIN, but authorization must use the DB profile.
      verifyToken: async (token) =>
        token === 'valid'
          ? ({ sub: customer.authUserId, role: 'ADMIN' } as VerifiedTokenPayload)
          : token === 'disabled'
            ? ({ sub: disabledAdmin.authUserId, role: 'ADMIN' } as VerifiedTokenPayload)
            : token === 'admin'
              ? ({ sub: admin.authUserId, role: 'ADMIN' } as VerifiedTokenPayload)
              : null,
      findUserProfile: async (authUserId) => profiles.get(authUserId) ?? null,
    }),
    (req, res) => {
      res.status(200).json({ role: req.user?.role });
    },
  );
  app.get(
    '/admin',
    requireAuth({
      verifyToken: async (token) =>
        token === 'valid' || token === 'admin'
          ? ({ sub: token === 'admin' ? admin.authUserId : customer.authUserId } as VerifiedTokenPayload)
          : null,
      findUserProfile: async (authUserId) => profiles.get(authUserId) ?? null,
    }),
    requireRole('ADMIN'),
    (_req, res) => {
      res.status(200).json({ ok: true });
    },
  );
  app.use(createErrorHandler(createLogger('silent')));

  it('rejects a request without a Bearer token', async () => {
    const response = await request(app).get('/protected');

    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
  });

  it('rejects an invalid token', async () => {
    const response = await request(app).get('/protected').set('Authorization', 'Bearer invalid');

    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({ error: { code: 'INVALID_TOKEN' } });
  });

  it('returns the role from the database profile, not the token claim', async () => {
    const response = await request(app).get('/protected').set('Authorization', 'Bearer valid');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ role: 'CUSTOMER' });
  });

  it('rejects a disabled account even with a valid token', async () => {
    const response = await request(app).get('/protected').set('Authorization', 'Bearer disabled');

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ error: { code: 'ACCOUNT_DISABLED' } });
  });

  it('forbids a CUSTOMER from an ADMIN-only route', async () => {
    const response = await request(app).get('/admin').set('Authorization', 'Bearer valid');

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });

  it('allows an ADMIN through the role guard', async () => {
    const response = await request(app).get('/admin').set('Authorization', 'Bearer admin');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });
  });
});
