import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { Auth } from '../src/auth/better-auth.js';
import { UserProfileModel } from '../src/models/user-profile.js';
import type { UserProfileDocument } from '../src/models/user-profile.js';
import { createLogger } from '../src/utils/logger.js';

const FRONTEND_ORIGIN = 'http://localhost:3000';

type TokenOutcome = 'valid' | 'expired' | 'malformed' | 'unknown-profile';

/**
 * Builds the app with a verifier that models the real JWT failure modes:
 * an expired token is rejected exactly like an invalid signature (null).
 */
function createTestApp(
  user: UserProfileDocument | null,
  tokenOutcome: TokenOutcome = 'valid',
) {
  vi.spyOn(UserProfileModel, 'findOne').mockReturnValue(user as never);

  const verifyToken = async (_token: string) => {
    if (tokenOutcome === 'expired') {
      // The verifier returns null for expired or badly signed tokens.
      return null;
    }
    if (tokenOutcome === 'unknown-profile') {
      return { sub: 'auth_missing_profile' };
    }
    return { sub: user?.authUserId ?? 'auth_unknown', role: 'ADMIN' };
  };

  return createApp({
    frontendOrigin: FRONTEND_ORIGIN,
    logger: createLogger('silent'),
    authIntegration: { auth: {} as Auth, verifyToken },
  });
}

function profile(overrides: Record<string, unknown> = {}): UserProfileDocument {
  return new UserProfileModel({
    _id: new Types.ObjectId(),
    authUserId: `auth_${new Types.ObjectId().toString()}`,
    role: 'CUSTOMER',
    isActive: true,
    ...overrides,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Phase 17: authentication regressions', () => {
  it.each([
    ['a missing token', undefined],
    ['a malformed scheme', 'Token abc'],
    ['a Bearer header without a token', 'Bearer'],
  ])('answers 401 for %s', async (_label, header) => {
    const app = createTestApp(profile());
    const requestBuilder = request(app).get('/api/me');
    const res = await (header ? requestBuilder.set('Authorization', header) : requestBuilder);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('answers 401 for an expired token, indistinguishable from an invalid one', async () => {
    const app = createTestApp(profile(), 'expired');
    const res = await request(app)
      .get('/api/me')
      .set('Authorization', 'Bearer expired-token');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  it('answers 401 when the token subject has no database profile', async () => {
    const app = createTestApp(null, 'unknown-profile');
    const res = await request(app)
      .get('/api/me')
      .set('Authorization', 'Bearer orphan-token');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('USER_NOT_FOUND');
  });

  it('answers 403 for an inactive account with an otherwise valid token', async () => {
    const inactive = profile({ role: 'ADMIN', isActive: false });
    const app = createTestApp(inactive);
    const res = await request(app)
      .get('/api/admin/overview')
      .set('Authorization', 'Bearer valid-token');

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ACCOUNT_DISABLED');
  });
});

describe('Phase 17: role and ownership regressions', () => {
  it('forbids a CUSTOMER from operator and admin-only actions', async () => {
    const customer = profile({ role: 'CUSTOMER' });
    const app = createTestApp(customer);

    const schedule = await request(app)
      .post(`/api/operator/collection-requests/${new Types.ObjectId()}/schedule`)
      .set('Authorization', 'Bearer valid-token')
      .send({ scheduledDate: '2027-01-01', scheduledTime: '10:00' });
    expect(schedule.status).toBe(403);

    const overview = await request(app)
      .get('/api/admin/overview')
      .set('Authorization', 'Bearer valid-token');
    expect(overview.status).toBe(403);

    const category = await request(app)
      .post('/api/categories')
      .set('Authorization', 'Bearer valid-token')
      .send({ name: 'Hazardous' });
    expect(category.status).toBe(403);
  });

  it('forbids an OPERATOR from customer-only and admin-only actions', async () => {
    const operator = profile({ role: 'OPERATOR' });
    const app = createTestApp(operator);

    const create = await request(app)
      .post('/api/collection-requests')
      .set('Authorization', 'Bearer valid-token')
      .send({});
    expect(create.status).toBe(403);

    const payments = await request(app)
      .post('/api/payments/sslcommerz/session')
      .set('Authorization', 'Bearer valid-token')
      .send({ collectionRequestId: String(new Types.ObjectId()) });
    expect(payments.status).toBe(403);

    const operators = await request(app)
      .get('/api/admin/operators')
      .set('Authorization', 'Bearer valid-token');
    expect(operators.status).toBe(403);
  });

  it('trusts the database role over the token claim (no privilege escalation)', async () => {
    // The verifier claims ADMIN, but the database says CUSTOMER.
    const customer = profile({ role: 'CUSTOMER' });
    const app = createTestApp(customer);

    const res = await request(app)
      .get('/api/admin/overview')
      .set('Authorization', 'Bearer claims-admin');

    expect(res.status).toBe(403);
  });
});
