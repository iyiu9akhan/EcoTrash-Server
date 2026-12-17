import cors from 'cors';
import express from 'express';
import type { Express } from 'express';
import type { Logger } from 'pino';
import { createErrorHandler, notFoundHandler } from './middleware/error-handler.js';
import { createRequestLogger } from './middleware/request-logger.js';
import { healthRouter } from './routes/health.js';

export interface AppOptions {
  frontendOrigin: string;
  logger: Logger;
}

export function createApp({ frontendOrigin, logger }: AppOptions): Express {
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
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      maxAge: 600,
    }),
  );

  app.use(express.json({ limit: '1mb' }));

  app.use(healthRouter);

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}
