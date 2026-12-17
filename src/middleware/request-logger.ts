import { pinoHttp } from 'pino-http';
import type { Logger } from 'pino';

/**
 * HTTP request logging. Redaction paths are configured on the base logger,
 * so they apply to every request log line produced here.
 */
export function createRequestLogger(logger: Logger) {
  return pinoHttp({ logger });
}
