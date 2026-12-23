import 'dotenv/config';
import { createApp } from '../dist/app.js';
import { createAuth } from '../dist/auth/better-auth.js';
import { createJwtVerifierFromEnv } from '../dist/auth/token-verifier.js';
import { loadEnv, resolveTrustProxy } from '../dist/config/env.js';
import { connectToDatabase, getDatabase } from '../dist/db/mongoose.js';
import { useMongoRateLimitStore } from '../dist/middleware/mongo-rate-limit-store.js';
import { createCloudinaryAdminClient } from '../dist/services/cloudinary.js';
import { geminiConfigFromEnv } from '../dist/services/gemini.js';
import { sslcommerzConfigFromEnv } from '../dist/services/sslcommerz.js';
import { createLogger } from '../dist/utils/logger.js';

/**
 * Vercel invokes this function many times per warm instance. The initialized
 * Express app is cached in a single module-level promise so the MongoDB
 * connection and integrations are created once, and a failed cold start is
 * retried on the next invocation.
 *
 * @type {Promise<import('express').Express> | undefined}
 */
let appPromise;

async function createServerApp() {
  const env = loadEnv();
  const logger = createLogger(env.LOG_LEVEL);

  await connectToDatabase(env.MONGODB_URI, logger);

  if (env.RATE_LIMIT_STORE === 'mongo') {
    await useMongoRateLimitStore(getDatabase());
  }

  const auth = createAuth({ db: getDatabase(), env });

  let uploadIntegration;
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

  // Server-only Gemini configuration: the key never leaves this process and
  // the model name always comes from GEMINI_MODEL.
  return createApp({
    frontendOrigin: env.FRONTEND_ORIGIN,
    logger,
    trustProxy: resolveTrustProxy(env),
    authIntegration: {
      auth,
      verifyToken: createJwtVerifierFromEnv(env),
    },
    ...(uploadIntegration ? { uploadIntegration } : {}),
    sslcommerzIntegration: { config: sslcommerzConfigFromEnv(env) },
    geminiIntegration: { config: geminiConfigFromEnv(env) },
  });
}

function getApp() {
  appPromise ??= createServerApp().catch((error) => {
    appPromise = undefined;
    throw error;
  });
  return appPromise;
}

/** Vercel entrypoint: the platform owns the listener, so never call listen. */
export default async function handler(req, res) {
  const app = await getApp();
  app(req, res);
}
