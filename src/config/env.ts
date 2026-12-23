import { z } from 'zod';

const nodeEnvSchema = z.enum(['development', 'test', 'production']);

const logLevelSchema = z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

function httpOrigin(field: string) {
  return z
    .string()
    .trim()
    .min(1, `${field} is required`)
    .refine((value) => {
      try {
        const url = new URL(value);
        return (
          (url.protocol === 'http:' || url.protocol === 'https:') &&
          url.pathname === '/' &&
          url.search === '' &&
          url.hash === ''
        );
      } catch {
        return false;
      }
    }, `must be an http(s) origin without a path, e.g. http://localhost:3000`)
    .transform((value) => new URL(value).origin);
}

function httpUrl(field: string) {
  return z
    .string()
    .trim()
    .min(1, `${field} is required`)
    .refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:';
      } catch {
        return false;
      }
    }, `${field} must be a valid http(s) URL`)
    .transform((value) => new URL(value).toString());
}

const booleanStringSchema = z.preprocess((value) => {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') {
      return true;
    }
    if (normalized === 'false') {
      return false;
    }
  }
  return value;
}, z.boolean());

const mongodbUriSchema = z
  .string()
  .trim()
  .min(1, 'MONGODB_URI is required')
  .refine(
    (value) => /^mongodb(\+srv)?:\/\/.+/.test(value),
    'must be a MongoDB connection string (mongodb:// or mongodb+srv://)',
  );

/**
 * Express `trust proxy` value: boolean, hop count, preset name (`loopback`,
 * `linklocal`, `uniquelocal`) or a comma-separated subnet list. An empty value
 * counts as unset.
 */
export type TrustProxySetting = boolean | number | string;

const trustProxySchema = z
  .string()
  .trim()
  .optional()
  .transform((value): TrustProxySetting | undefined => {
    if (value === undefined || value === '') {
      return undefined;
    }

    const normalized = value.toLowerCase();
    if (normalized === 'true') {
      return true;
    }
    if (normalized === 'false') {
      return false;
    }
    if (/^\d+$/.test(normalized)) {
      return Number(normalized);
    }

    // Express accepts named ranges and comma-separated subnet lists verbatim.
    return value;
  });

export const envSchema = z
  .object({
    NODE_ENV: nodeEnvSchema.default('development'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(5000),
    FRONTEND_ORIGIN: httpOrigin('FRONTEND_ORIGIN'),
    MONGODB_URI: mongodbUriSchema,
    LOG_LEVEL: logLevelSchema.default('info'),
    // Reverse-proxy hops trusted for req.ip (rate limiting, request logs).
    TRUST_PROXY: trustProxySchema,
    // Where custom rate-limit buckets live. "mongo" shares them across every
    // serverless instance; "memory" is per-process and only suitable locally.
    RATE_LIMIT_STORE: z.enum(['memory', 'mongo']).default('memory'),

    // Better Auth
    BETTER_AUTH_SECRET: z
      .string()
      .min(32, 'BETTER_AUTH_SECRET must be at least 32 characters'),
    BETTER_AUTH_URL: httpOrigin('BETTER_AUTH_URL'),
    GOOGLE_CLIENT_ID: z.string().trim().min(1).optional(),
    GOOGLE_CLIENT_SECRET: z.string().trim().min(1).optional(),

    // JWT access tokens
    JWT_ISSUER: z.string().trim().min(1, 'JWT_ISSUER is required'),
    JWT_AUDIENCE: z.string().trim().min(1, 'JWT_AUDIENCE is required'),
    JWT_EXPIRES_IN: z.string().trim().min(1).default('15m'),
    JWT_KEY_ROTATION_INTERVAL_SECONDS: z.coerce.number().int().positive().default(2_592_000),
    JWT_KEY_GRACE_PERIOD_SECONDS: z.coerce.number().int().positive().default(86_400),

    // Cloudinary signed uploads. All three credentials are optional so the
    // server can run without image uploads (for example in tests), but they
    // must be configured together.
    CLOUDINARY_CLOUD_NAME: z.string().trim().min(1).max(120).optional(),
    CLOUDINARY_API_KEY: z.string().trim().min(1).max(120).optional(),
    CLOUDINARY_API_SECRET: z.string().trim().min(1).max(200).optional(),
    CLOUDINARY_FOLDER_ROOT: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[a-z0-9][a-z0-9_/-]*$/i, 'must be a Cloudinary folder path')
      .default('ecotrash'),
    CLOUDINARY_UPLOAD_TTL_SECONDS: z.coerce.number().int().min(30).max(3_600).default(300),

    // SSLCommerz payment gateway. Optional at startup so unrelated routes,
    // builds, and tests work before tunnel URLs are configured; validated
    // lazily at payment-session creation and callback validation time.
    SSLCOMMERZ_STORE_ID: z.string().trim().min(1).max(120).optional(),
    SSLCOMMERZ_STORE_PASS: z.string().trim().min(1).max(200).optional(),
    SSLCOMMERZ_STORE_IS_LIVE: booleanStringSchema.default(false),
    SSLCOMMERZ_SUCCESS_URL: httpUrl('SSLCOMMERZ_SUCCESS_URL').optional(),
    SSLCOMMERZ_FAIL_URL: httpUrl('SSLCOMMERZ_FAIL_URL').optional(),
    SSLCOMMERZ_CANCEL_URL: httpUrl('SSLCOMMERZ_CANCEL_URL').optional(),
    SSLCOMMERZ_IPN_URL: httpUrl('SSLCOMMERZ_IPN_URL').optional(),

    // Gemini recycling assistant. Server-only secrets: never mirror these as
    // NEXT_PUBLIC_* variables. Both are optional at startup so unrelated
    // routes, builds and tests work; the assistant reports "not configured"
    // until they are set.
    GEMINI_API_KEY: z.string().trim().min(1).max(300).optional(),
    GEMINI_MODEL: z.string().trim().min(1).max(120).optional(),
  })
  .superRefine((value, ctx) => {
    // The deployed frontend and API are HTTPS-only. Refusing plain HTTP in
    // production protects both the CORS origin and Better Auth's base URL
    // (cookies are only sent Secure over HTTPS).
    if (value.NODE_ENV === 'production') {
      for (const field of ['FRONTEND_ORIGIN', 'BETTER_AUTH_URL'] as const) {
        if (!value[field].startsWith('https://')) {
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: `${field} must use https in production`,
          });
        }
      }
    }

    const hasClientId = value.GOOGLE_CLIENT_ID !== undefined;
    const hasClientSecret = value.GOOGLE_CLIENT_SECRET !== undefined;

    if (hasClientId !== hasClientSecret) {
      ctx.addIssue({
        code: 'custom',
        path: [hasClientId ? 'GOOGLE_CLIENT_SECRET' : 'GOOGLE_CLIENT_ID'],
        message: 'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together',
      });
    }

    const cloudinaryValues = [
      value.CLOUDINARY_CLOUD_NAME,
      value.CLOUDINARY_API_KEY,
      value.CLOUDINARY_API_SECRET,
    ];
    const configured = cloudinaryValues.filter((entry) => entry !== undefined).length;

    if (configured !== 0 && configured !== cloudinaryValues.length) {
      for (const [index, field] of [
        'CLOUDINARY_CLOUD_NAME',
        'CLOUDINARY_API_KEY',
        'CLOUDINARY_API_SECRET',
      ].entries()) {
        if (cloudinaryValues[index] === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: 'CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET must be set together',
          });
        }
      }
    }

    const hasSslStoreId = value.SSLCOMMERZ_STORE_ID !== undefined;
    const hasSslStorePass = value.SSLCOMMERZ_STORE_PASS !== undefined;
    if (hasSslStoreId !== hasSslStorePass) {
      ctx.addIssue({
        code: 'custom',
        path: [hasSslStoreId ? 'SSLCOMMERZ_STORE_PASS' : 'SSLCOMMERZ_STORE_ID'],
        message: 'SSLCOMMERZ_STORE_ID and SSLCOMMERZ_STORE_PASS must be set together',
      });
    }

  });

export type Env = z.infer<typeof envSchema>;

/**
 * Express `trust proxy` setting for this deployment. An explicit TRUST_PROXY
 * always wins; otherwise production trusts one proxy hop (Render, Vercel,
 * Cloudflare) while local development stays untrusted so a client cannot spoof
 * X-Forwarded-For and dodge IP rate limits.
 */
export function resolveTrustProxy(
  env: Pick<Env, 'TRUST_PROXY' | 'NODE_ENV'>,
): TrustProxySetting {
  if (env.TRUST_PROXY !== undefined) {
    return env.TRUST_PROXY;
  }
  return env.NODE_ENV === 'production' ? 1 : false;
}

/** Environment needed by database-only scripts (seed, admin bootstrap). */
export const databaseEnvSchema = z.object({
  NODE_ENV: nodeEnvSchema.default('development'),
  MONGODB_URI: mongodbUriSchema,
  LOG_LEVEL: logLevelSchema.default('info'),
});

export type DatabaseEnv = z.infer<typeof databaseEnvSchema>;

export class EnvValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(
      ['Invalid environment configuration:', ...issues.map((issue) => `  - ${issue}`)].join('\n'),
    );
    this.name = 'EnvValidationError';
    this.issues = issues;
  }
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const key = issue.path.join('.') || '(root)';
    return `${key}: ${issue.message}`;
  });
}

/**
 * Validates raw environment variables and returns a typed configuration object.
 * Throws EnvValidationError listing every invalid or missing variable.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    throw new EnvValidationError(formatIssues(result.error));
  }

  return result.data;
}

/** Same fail-fast validation for scripts that only need MongoDB access. */
export function loadDatabaseEnv(source: NodeJS.ProcessEnv = process.env): DatabaseEnv {
  const result = databaseEnvSchema.safeParse(source);

  if (!result.success) {
    throw new EnvValidationError(formatIssues(result.error));
  }

  return result.data;
}
