import cors from 'cors';
import express from 'express';
import type { Express } from 'express';
import { toNodeHandler } from 'better-auth/node';
import type { Logger } from 'pino';
import type { Auth } from './auth/better-auth.js';
import type { TokenVerifier } from './auth/token-verifier.js';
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

export interface AppOptions {
  frontendOrigin: string;
  logger: Logger;
  authIntegration?: AuthIntegration;
  uploadIntegration?: UploadIntegration;
  sslcommerzIntegration?: SslcommerzIntegration;
  geminiIntegration?: GeminiIntegration;
}

export function createApp({
  frontendOrigin,
  logger,
  authIntegration,
  uploadIntegration,
  sslcommerzIntegration,
  geminiIntegration,
}: AppOptions): Express {
  const app = express();

  app.disable('x-powered-by');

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

  // Better Auth needs the raw request stream, so mount it before express.json().
  if (authIntegration) {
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
