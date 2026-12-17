import 'dotenv/config';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { Logger } from 'pino';
import { createApp } from './app.js';
import { createAuth } from './auth/better-auth.js';
import { createJwtVerifierFromEnv } from './auth/token-verifier.js';
import { EnvValidationError, loadEnv } from './config/env.js';
import { connectToDatabase, disconnectFromDatabase, getDatabase } from './db/mongoose.js';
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
  const app = createApp({
    frontendOrigin: env.FRONTEND_ORIGIN,
    logger,
    authIntegration: {
      auth,
      verifyToken: createJwtVerifierFromEnv(env),
    },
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
    console.error('Failed to start EcoTrash-Server:', error);
  }
  process.exit(1);
});
