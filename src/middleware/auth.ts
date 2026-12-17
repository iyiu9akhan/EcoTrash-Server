import type { Request, RequestHandler } from 'express';
import { AppError } from '../errors/app-error.js';
import type { UserProfileDocument } from '../models/user-profile.js';
import type { VerifiedTokenPayload } from '../types/auth.js';
import type { Role } from '../types/enums.js';

export interface AuthDependencies {
  verifyToken: (token: string) => Promise<VerifiedTokenPayload | null>;
  findUserProfile: (authUserId: string) => Promise<UserProfileDocument | null>;
}

export function readBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header) {
    return null;
  }

  const [scheme, token] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    return null;
  }

  return token;
}

/**
 * Cryptographically verifies the Bearer JWT, then loads the current
 * UserProfile from MongoDB. Role and active state always come from the
 * database record, never from token or client state.
 */
export function requireAuth(dependencies: AuthDependencies): RequestHandler {
  return async (req, _res, next) => {
    try {
      const token = readBearerToken(req);
      if (!token) {
        throw new AppError('Missing Bearer token', {
          statusCode: 401,
          code: 'UNAUTHENTICATED',
        });
      }

      const payload = await dependencies.verifyToken(token);
      if (!payload) {
        throw new AppError('Invalid or expired token', {
          statusCode: 401,
          code: 'INVALID_TOKEN',
        });
      }

      const user = await dependencies.findUserProfile(payload.sub);
      if (!user) {
        throw new AppError('User profile not found', {
          statusCode: 401,
          code: 'USER_NOT_FOUND',
        });
      }

      if (!user.isActive) {
        throw new AppError('Account is disabled', {
          statusCode: 403,
          code: 'ACCOUNT_DISABLED',
        });
      }

      req.auth = { userId: payload.sub, payload };
      req.user = user;
      next();
    } catch (error) {
      next(error);
    }
  };
}

export function requireRole(...roles: readonly Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) {
      next(
        new AppError('Authentication required', {
          statusCode: 401,
          code: 'UNAUTHENTICATED',
        }),
      );
      return;
    }

    if (!roles.includes(req.user.role)) {
      next(
        new AppError('Insufficient permissions', {
          statusCode: 403,
          code: 'FORBIDDEN',
        }),
      );
      return;
    }

    next();
  };
}
