import { APIError, betterAuth } from 'better-auth';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { jwt } from 'better-auth/plugins';
import type { Db } from 'mongodb';
import type { Env } from '../config/env.js';
import { UserProfileModel } from '../models/user-profile.js';
import { normalizeBangladeshPhone } from '../utils/validation.js';

/**
 * Better Auth owns the authentication collections (`user`, `session`,
 * `account`, `verification`) and the JWT plugin owns `jwks`. This project
 * never defines Mongoose models for them and never writes auth credentials.
 *
 * Application data links to an authenticated identity through
 * `UserProfile.authUserId`, which stores Better Auth's `user.id`.
 */
export interface CreateAuthOptions {
  db: Db;
  env: Env;
}

/**
 * Origins allowed to start auth flows and receive redirects. The deployed (or
 * local) frontend comes from FRONTEND_ORIGIN and this API from
 * BETTER_AUTH_URL. Localhost stays trusted outside production so a deployed
 * API can still be exercised from a local frontend during development.
 */
export function trustedOriginsFor(env: Env): string[] {
  const origins = new Set([env.FRONTEND_ORIGIN, env.BETTER_AUTH_URL]);

  // Localhost is a development convenience only. Production (and Vercel
  // previews, which also run with NODE_ENV=production) must never trust it,
  // so a deployed API cannot be driven from a local page.
  if (env.NODE_ENV !== 'production') {
    origins.add('http://localhost:3000');
    origins.add('http://localhost:5000');
  }

  return [...origins];
}

export function createAuth({ db, env }: CreateAuthOptions) {
  const googleClientId = env.GOOGLE_CLIENT_ID;
  const googleClientSecret = env.GOOGLE_CLIENT_SECRET;
  const socialProviders =
    googleClientId !== undefined && googleClientSecret !== undefined
      ? { google: { clientId: googleClientId, clientSecret: googleClientSecret } }
      : {};
  const usesHttps = env.BETTER_AUTH_URL.startsWith('https://');

  return betterAuth({
    appName: 'EcoTrash',
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    database: mongodbAdapter(db),
    trustedOrigins: trustedOriginsFor(env),

    // Better Auth's limiter is on by default in production; these explicit
    // rules tighten credential endpoints and persist buckets in MongoDB so
    // limits are shared by every serverless instance.
    rateLimit: {
      enabled: true,
      window: 60,
      max: 100,
      storage: 'database',
      customRules: {
        '/sign-in/email': { window: 60, max: 10 },
        '/sign-up/email': { window: 60, max: 5 },
        '/sign-in/social': { window: 60, max: 10 },
        '/token': { window: 60, max: 30 },
      },
    },

    // The frontend and API are separate sites (different *.vercel.app hosts),
    // so browsers only set/send the auth cookies on cross-site requests when
    // they are SameSite=None; Secure. `vercel.app` is a public suffix, which
    // makes a shared Domain cookie impossible: the cookies stay host-only for
    // the API origin with Path=/. Plain-HTTP localhost keeps the defaults.
    advanced: {
      useSecureCookies: usesHttps,
      defaultCookieAttributes: usesHttps
        ? { sameSite: 'none', secure: true, path: '/' }
        : { path: '/' },
    },

    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      // No email provider is part of the project requirements, so sign-up is
      // not blocked on a verification link. Account linking below still
      // refuses to trust an unverified local row.
      requireEmailVerification: false,
    },

    // Phone is collected at email/password registration and validated in the
    // create hook below. It stays optional at the Better Auth layer because
    // Google sign-in cannot supply a phone number; Google users add theirs
    // later from their profile instead of being blocked from signing in.
    user: {
      additionalFields: {
        phone: {
          type: 'string',
          required: false,
        },
      },
    },

    account: {
      // Explicit linking policy: only Google is trusted to prove ownership,
      // and an unverified local row can never be claimed through it. This is
      // the pre-hijack path where an attacker registers the victim's email
      // first and waits for the victim's OAuth sign-in to attach to it.
      accountLinking: {
        enabled: true,
        trustedProviders: ['google'],
        requireLocalEmailVerified: true,
      },
    },

    ...(Object.keys(socialProviders).length > 0 ? { socialProviders } : {}),

    databaseHooks: {
      user: {
        create: {
          // Email/password registration must carry a valid phone number.
          // Google sign-in cannot supply one, so it stays exempt: the hook
          // context path identifies the endpoint that is creating the user
          // ('/sign-up/email' for email/password, the OAuth callback for
          // Google). When no path is available, an unverified email marks
          // the email/password flow while Google emails arrive verified.
          before: async (user, context) => {
            const phone = (user as { phone?: unknown }).phone;
            const rawPath = (context as { path?: unknown } | undefined)?.path;
            const path = typeof rawPath === 'string' && rawPath.length > 0 ? rawPath : undefined;
            const emailVerified = (user as { emailVerified?: unknown }).emailVerified;
            const isEmailPasswordSignUp =
              path === '/sign-up/email' || (path === undefined && emailVerified === false);

            if (typeof phone === 'string' && phone.trim().length > 0) {
              const normalized = normalizeBangladeshPhone(phone);
              if (!/^\+?[1-9]\d{1,14}$/.test(normalized)) {
                throw new APIError('BAD_REQUEST', {
                  message: 'Enter a valid phone number in the 01XXXXXXXXX format.',
                });
              }
              return;
            }

            if (isEmailPasswordSignUp) {
              throw new APIError('BAD_REQUEST', {
                message: 'Enter a valid phone number in the 01XXXXXXXXX format.',
              });
            }
          },
          // Every public sign-up (email/password or Google) gets a CUSTOMER
          // profile. Role changes only happen through server-side code.
          after: async (user) => {
            const rawPhone = (user as { phone?: unknown }).phone;
            const phone =
              typeof rawPhone === 'string' && rawPhone.trim().length > 0
                ? normalizeBangladeshPhone(rawPhone)
                : null;
            await UserProfileModel.updateOne(
              { authUserId: user.id },
              {
                $setOnInsert: {
                  authUserId: user.id,
                  role: 'CUSTOMER',
                  isActive: true,
                },
                ...(phone && /^\+?[1-9]\d{1,14}$/.test(phone) ? { $set: { phone } } : {}),
              },
              { upsert: true, runValidators: true },
            );
          },
        },
      },
    },

    plugins: [
      jwt({
        jwt: {
          issuer: env.JWT_ISSUER,
          audience: env.JWT_AUDIENCE,
          expirationTime: env.JWT_EXPIRES_IN,
          // Do not put role or active state in the token. Those are loaded
          // from the UserProfile on every authenticated request.
          definePayload: ({ user }) => ({
            email: user.email,
            name: user.name,
          }),
        },
        jwks: {
          // Ed25519 asymmetric keys are generated and stored by Better Auth
          // in the `jwks` collection. Public keys are exposed at
          // /api/auth/jwks for verification; private keys are encrypted with
          // BETTER_AUTH_SECRET.
          keyPairConfig: { alg: 'EdDSA', crv: 'Ed25519' },
          rotationInterval: env.JWT_KEY_ROTATION_INTERVAL_SECONDS,
          gracePeriod: env.JWT_KEY_GRACE_PERIOD_SECONDS,
          // The JWKS public keys are the verification material. Do not
          // disable rotation: old tokens stay verifiable during gracePeriod.
        },
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
