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

const mongodbUriSchema = z
  .string()
  .trim()
  .min(1, 'MONGODB_URI is required')
  .refine(
    (value) => /^mongodb(\+srv)?:\/\/.+/.test(value),
    'must be a MongoDB connection string (mongodb:// or mongodb+srv://)',
  );

export const envSchema = z
  .object({
    NODE_ENV: nodeEnvSchema.default('development'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(5000),
    FRONTEND_ORIGIN: httpOrigin('FRONTEND_ORIGIN'),
    MONGODB_URI: mongodbUriSchema,
    LOG_LEVEL: logLevelSchema.default('info'),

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
  })
  .superRefine((value, ctx) => {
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
  });

export type Env = z.infer<typeof envSchema>;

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
