import { z } from 'zod';

const nodeEnvSchema = z.enum(['development', 'test', 'production']);

const logLevelSchema = z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

const httpOriginSchema = z
  .string()
  .trim()
  .min(1, 'FRONTEND_ORIGIN is required')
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
  }, 'must be an http(s) origin without a path, e.g. http://localhost:5173')
  .transform((value) => new URL(value).origin);

const mongodbUriSchema = z
  .string()
  .trim()
  .min(1, 'MONGODB_URI is required')
  .refine(
    (value) => /^mongodb(\+srv)?:\/\/.+/.test(value),
    'must be a MongoDB connection string (mongodb:// or mongodb+srv://)',
  );

export const envSchema = z.object({
  NODE_ENV: nodeEnvSchema.default('development'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  FRONTEND_ORIGIN: httpOriginSchema,
  MONGODB_URI: mongodbUriSchema,
  LOG_LEVEL: logLevelSchema.default('info'),
});

export type Env = z.infer<typeof envSchema>;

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

/**
 * Validates raw environment variables and returns a typed configuration object.
 * Throws EnvValidationError listing every invalid or missing variable.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const key = issue.path.join('.') || '(root)';
      return `${key}: ${issue.message}`;
    });
    throw new EnvValidationError(issues);
  }

  return result.data;
}
