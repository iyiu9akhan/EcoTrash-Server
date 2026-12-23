/// <reference path="./types/express.d.ts" />
import cors from 'cors';
import express from 'express';
import type { Express, RequestHandler } from 'express';
import { toNodeHandler } from 'better-auth/node';
import type { Logger } from 'pino';
import type { Auth } from './auth/better-auth.js';
import type { TokenVerifier } from './auth/token-verifier.js';
import type { TrustProxySetting } from './config/env.js';
import { AppError } from './errors/app-error.js';
import { createErrorHandler, notFoundHandler } from './middleware/error-handler.js';
import { createRequestLogger } from './middleware/request-logger.js';
import { UserProfileModel } from './models/user-profile.js';
import { createApiRouter } from './routes/api.js';
import { healthRouter } from './routes/health.js';
import type { UploadIntegration } from './services/cloudinary.js';
import type { GeminiIntegration } from './services/gemini.js';
import type { SslcommerzIntegration } from './services/sslcommerz.js';

export interface AuthIntegration {
  auth: Auth;
  verifyToken: TokenVerifier;
}

/** Better Auth reads the raw stream, so its body cap is enforced before it. */
export const AUTH_BODY_LIMIT_BYTES = 1024 * 1024;

/**
 * Rejects oversized Better Auth bodies from their Content-Length before the
 * auth handler consumes the stream. Requests without a length header are left
 * to Better Auth.
 */
export function enforceAuthBodyLimit(limitBytes = AUTH_BODY_LIMIT_BYTES): RequestHandler {
  return (req, _res, next) => {
    const rawLength = req.headers['content-length'];
    const length = rawLength === undefined ? 0 : Number(rawLength);

    if (Number.isFinite(length) && length > limitBytes) {
      next(
        new AppError('Request body is too large', {
          statusCode: 413,
          code: 'PAYLOAD_TOO_LARGE',
          details: { maxBytes: limitBytes },
        }),
      );
      return;
    }

    next();
  };
}

export interface AppOptions {
  frontendOrigin: string;
  logger: Logger;
  authIntegration?: AuthIntegration;
  uploadIntegration?: UploadIntegration;
  sslcommerzIntegration?: SslcommerzIntegration;
  geminiIntegration?: GeminiIntegration;
  /** Express `trust proxy` setting; see resolveTrustProxy in config/env.ts. */
  trustProxy?: TrustProxySetting;
}

/**
 * Applies the Express `trust proxy` setting used by req.ip/req.ips. Rate
 * limiters and request logs read the client IP from there, so behind a
 * reverse proxy this must match the actual number of hops.
 */
export function configureTrustProxy(app: Express, setting: TrustProxySetting | undefined): void {
  if (setting !== undefined) {
    app.set('trust proxy', setting);
  }
}

export function createApp({
  frontendOrigin,
  logger,
  authIntegration,
  uploadIntegration,
  sslcommerzIntegration,
  geminiIntegration,
  trustProxy,
}: AppOptions): Express {
  const app = express();

  app.disable('x-powered-by');
  configureTrustProxy(app, trustProxy);

  app.use(createRequestLogger(logger));

  app.use(
    cors({
      origin: (requestOrigin, callback) => {
        // Requests without an Origin header (curl, probes, same-origin) pass.
        // Browsers only receive CORS headers for the configured frontend origin.
        callback(null, requestOrigin === undefined || requestOrigin === frontendOrigin);
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      maxAge: 600,
    }),
  );

  // Better Auth needs the raw request stream, so mount it before
  // express.json(). Content-Length is checked here because the JSON body limit
  // below cannot apply to a handler that reads the stream itself.
  if (authIntegration) {
    app.use('/api/auth', enforceAuthBodyLimit());
    app.all('/api/auth/*splat', toNodeHandler(authIntegration.auth));
  }

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));

  app.use(healthRouter);

  if (authIntegration) {
    app.use(
      '/api',
      createApiRouter({
        auth: authIntegration.auth,
        authDependencies: {
          verifyToken: authIntegration.verifyToken,
          findUserProfile: async (authUserId) => UserProfileModel.findOne({ authUserId }),
        },
        frontendOrigin,
        ...(uploadIntegration ? { uploadIntegration } : {}),
        ...(sslcommerzIntegration ? { sslcommerzIntegration } : {}),
        ...(geminiIntegration ? { geminiIntegration } : {}),
      }),
    );
  }

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}