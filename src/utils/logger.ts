import pino from 'pino';
import type { DestinationStream, Logger, LoggerOptions } from 'pino';

/**
 * Paths redacted from every log entry. Covers credentials in request
 * headers/bodies and top-level secret configuration fields.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.headers["x-auth-token"]',
  'req.headers["x-goog-api-key"]',
  'res.headers["set-cookie"]',
  'req.body.password',
  'req.body.currentPassword',
  'req.body.newPassword',
  'req.body.token',
  'req.body.refreshToken',
  'req.body.secret',
  'req.body.apiKey',
  'req.body.storePass',
  'req.body.signature',
  '*.password',
  '*.token',
  '*.secret',
  '*.apiSecret',
  '*.apiKey',
  '*.storePass',
  '*.storePasswd',
  '*.sessionKey',
  '*.signature',
  '*.authorization',
  'apiKey',
  'storePass',
  'storePasswd',
  'sessionKey',
  'MONGODB_URI',
  'BETTER_AUTH_SECRET',
  'CLOUDINARY_API_SECRET',
  'GEMINI_API_KEY',
  'SSLCOMMERZ_STORE_PASS',
] as const;

export function createLogger(level: string, destination?: DestinationStream): Logger {
  const options: LoggerOptions = {
    level,
    base: { service: 'ecotrash-server' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [...REDACT_PATHS],
      censor: '[REDACTED]',
    },
  };

  return destination ? pino(options, destination) : pino(options);
}
