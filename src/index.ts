import 'dotenv/config';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { Logger } from 'pino';
import { createApp } from './app.js';
import { createAuth } from './auth/better-auth.js';
import { createJwtVerifierFromEnv } from './auth/token-verifier.js';
import { EnvValidationError, loadEnv, resolveTrustProxy } from './config/env.js';
import { connectToDatabase, disconnectFromDatabase, getDatabase } from './db/mongoose.js';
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

const SHUTDOWN_TIMEOUT_MS = 10_000;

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
  const env = loadEnv();
  const logger = createLogger(env.LOG_LEVEL);

  await connectToDatabase(env.MONGODB_URI, logger);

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
