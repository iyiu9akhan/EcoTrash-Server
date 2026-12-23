import 'dotenv/config';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Express } from 'express';
import type { Logger } from 'pino';
import { createApp } from './app.js';
import { createAuth } from './auth/better-auth.js';
import { createJwtVerifierFromEnv } from './auth/token-verifier.js';
import { EnvValidationError, loadEnv, resolveTrustProxy } from './config/env.js';
import type { Env } from './config/env.js';
import { connectToDatabase, disconnectFromDatabase, getDatabase } from './db/mongoose.js';
import { useMongoRateLimitStore } from './middleware/mongo-rate-limit-store.js';
import {
  createCloudinaryAdminClient,
  type UploadIntegration,
} from './services/cloudinary.js';
import { geminiConfigFromEnv, type GeminiIntegration } from './services/gemini.js';
import {
  sslcommerzConfigFromEnv,
  type SslcommerzIntegration,
} from './services/sslcommerz.js';
import { createLogger } from './utils/logger.js';
import { isLocalMongoUri, isLocalUrl } from './utils/network.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

/** Vercel sets VERCEL=1 and owns the HTTP listener in serverless deployments. */
const isVercel = Boolean(process.env['VERCEL']);

interface ServerContext {
  app: Express;
  env: Env;
  logger: Logger;
}

let contextPromise: Promise<ServerContext> | undefined;

async function createServerContext(): Promise<ServerContext> {
  const env = loadEnv();
  const logger = createLogger(env.LOG_LEVEL);

  // A development process must not silently write into a shared database.
  if (env.NODE_ENV !== 'production' && !isLocalMongoUri(env.MONGODB_URI)) {
    logger.warn(
      'MONGODB_URI points at a remote database while NODE_ENV is not production. Writes from this machine (requests, uploads, payments, admin actions) affect that shared database - use a local MongoDB for development.',
    );
  }

  // Payment callbacks are delivered by SSLCommerz to these URLs. In a local
  // process they must stay local (or a tunnel you control), otherwise a local
  // payment test finalizes state on a deployed environment.
  const remoteCallbackUrls = [
    env.SSLCOMMERZ_SUCCESS_URL,
    env.SSLCOMMERZ_FAIL_URL,
    env.SSLCOMMERZ_CANCEL_URL,
    env.SSLCOMMERZ_IPN_URL,
  ].filter((url): url is string => url !== undefined && !isLocalUrl(url));

  if (env.NODE_ENV !== 'production' && remoteCallbackUrls.length > 0) {
    logger.warn(
      { remoteCallbackUrls: remoteCallbackUrls.length },
      'SSLCommerz callback URLs are not localhost in a development process. Do not initiate real payments from this machine; keep gateway testing on local/tunnel URLs.',
    );
  }

  await connectToDatabase(env.MONGODB_URI, logger);

  if (env.RATE_LIMIT_STORE === 'mongo') {
    await useMongoRateLimitStore(getDatabase());
  }

  const auth = createAuth({ db: getDatabase(), env });

  let uploadIntegration: UploadIntegration | undefined;
  if (
    env.CLOUDINARY_CLOUD_NAME !== undefined &&
    env.CLOUDINARY_API_KEY !== undefined &&
    env.CLOUDINARY_API_SECRET !== undefined
  ) {
    const config = {
      cloudName: env.CLOUDINARY_CLOUD_NAME,
      apiKey: env.CLOUDINARY_API_KEY,
      apiSecret: env.CLOUDINARY_API_SECRET,
      folderRoot: env.CLOUDINARY_FOLDER_ROOT,
      uploadTtlSeconds: env.CLOUDINARY_UPLOAD_TTL_SECONDS,
    };
    uploadIntegration = {
      config,
      adminClient: createCloudinaryAdminClient(config),
    };
  }

  const sslcommerzIntegration: SslcommerzIntegration = {
    config: sslcommerzConfigFromEnv(env),
  };

  // Server-only Gemini configuration: the key never leaves this process and
  // the model name always comes from GEMINI_MODEL.
  const geminiIntegration: GeminiIntegration = {
    config: geminiConfigFromEnv(env),
  };

  const app = createApp({
    frontendOrigin: env.FRONTEND_ORIGIN,
    logger,
    trustProxy: resolveTrustProxy(env),
    authIntegration: {
      auth,
      verifyToken: createJwtVerifierFromEnv(env),
    },
    ...(uploadIntegration ? { uploadIntegration } : {}),
    sslcommerzIntegration,
    geminiIntegration,
  });

  return { app, env, logger };
}

/**
 * Builds the Express app once per process. Warm serverless invocations reuse
 * the same app (and its cached MongoDB connection); a failed cold start is
 * retried by the next invocation instead of being cached forever.
 */
function getServerContext(): Promise<ServerContext> {
  contextPromise ??= createServerContext().catch((error: unknown) => {
    contextPromise = undefined;
    throw error;
  });
  return contextPromise;
}

/** The Express app, initialized lazily. */
export async function getApp(): Promise<Express> {
  return (await getServerContext()).app;
}

/**
 * Vercel serverless entrypoint: the platform provides the request/response
 * pair and its own listener, so this never calls `app.listen`.
 */
export default async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const app = await getApp();
  app(request, response);
}

function registerShutdownHandlers(server: Server, logger: Logger): void {
  let shuttingDown = false;

  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutdown signal received');

    const forceExit = setTimeout(() => {
      logger.error('Graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    server.close((serverError) => {
      void (async () => {
        try {
          if (serverError) {
            throw serverError;
          }
          await disconnectFromDatabase(logger);
          clearTimeout(forceExit);
          logger.info('Graceful shutdown complete');
          process.exit(0);
        } catch (error) {
          logger.error({ err: error }, 'Graceful shutdown failed');
          process.exit(1);
        }
      })();
    });

    server.closeIdleConnections();
  };

  process.once('SIGINT', () => {
    shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    shutdown('SIGTERM');
  });
}

async function main(): Promise<void> {
  const { app, env, logger } = await getServerContext();
  const server = createServer(app);

  server.on('error', (error) => {
    logger.error({ err: error }, 'HTTP server error');
    process.exitCode = 1;
  });

  server.listen(env.PORT, () => {
    logger.info({ port: env.PORT, environment: env.NODE_ENV }, 'EcoTrash-Server listening');
  });

  registerShutdownHandlers(server, logger);
}

// Vercel invokes the exported handler; only a real host process listens.
if (!isVercel) {
  main().catch((error: unknown) => {
    if (error instanceof EnvValidationError) {
      console.error(error.message);
    } else {
      // Only the message is printed: a raw error object can carry connection
      // strings or request details with credentials.
      console.error(
        'Failed to start EcoTrash-Server:',
        error instanceof Error ? error.message : 'Unknown error',
      );
    }
    process.exit(1);
  });
}
