export interface AppErrorOptions {
  statusCode: number;
  code: string;
  details?: unknown;
  cause?: unknown;
}

/**
 * Operational error with an HTTP status and a stable machine-readable code.
 * The centralized error handler turns it into the public JSON error shape.
 */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: unknown;

  constructor(message: string, options: AppErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.details = options.details;
  }
}
