import { betterAuth } from 'better-auth';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { jwt } from 'better-auth/plugins';
import type { Db } from 'mongodb';
import type { Env } from '../config/env.js';
import { UserProfileModel } from '../models/user-profile.js';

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

export function createAuth({ db, env }: CreateAuthOptions) {
  const googleClientId = env.GOOGLE_CLIENT_ID;
  const googleClientSecret = env.GOOGLE_CLIENT_SECRET;
  const socialProviders =
    googleClientId !== undefined && googleClientSecret !== undefined
      ? { google: { clientId: googleClientId, clientSecret: googleClientSecret } }
      : {};

  return betterAuth({
    appName: 'EcoTrash',
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    database: mongodbAdapter(db),
    trustedOrigins: [env.FRONTEND_ORIGIN, env.BETTER_AUTH_URL],

    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      requireEmailVerification: false,
    },

    ...(Object.keys(socialProviders).length > 0 ? { socialProviders } : {}),

    databaseHooks: {
      user: {
        create: {
          // Every public sign-up (email/password or Google) gets a CUSTOMER
          // profile. Role changes only happen through server-side code.
          after: async (user) => {
            await UserProfileModel.updateOne(
              { authUserId: user.id },
              {
                $setOnInsert: {
                  authUserId: user.id,
                  role: 'CUSTOMER',
                  isActive: true,
                },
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
