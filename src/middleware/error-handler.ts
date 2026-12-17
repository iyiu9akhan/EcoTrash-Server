import mongoose from 'mongoose';
import { ZodError } from 'zod';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { Logger } from 'pino';
import { AppError } from '../errors/app-error.js';

interface ErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

interface NormalizedError {
  statusCode: number;
  code: string;
  message: string;
  details?: unknown;
}

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(
    new AppError(`Route ${req.method} ${req.path} not found`, {
      statusCode: 404,
      code: 'NOT_FOUND',
    }),
  );
};

function getHttpStatusCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }

  const record = error as Record<string, unknown>;
  const candidate = record['status'] ?? record['statusCode'];

  return typeof candidate === 'number' && candidate >= 400 && candidate <= 599
    ? candidate
    : undefined;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as Record<string, unknown>)['code'] === 11_000
  );
}

function normalizeError(error: unknown): NormalizedError {
  if (error instanceof AppError) {
    return {
      statusCode: error.statusCode,
      code: error.code,
      message: error.message,
      details: error.details,
    };
  }

  if (error instanceof ZodError) {
    return {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      details: error.issues,
    };
  }

  if (error instanceof mongoose.Error.ValidationError) {
    return {
      statusCode: 400,
      code: 'DATABASE_VALIDATION_ERROR',
      message: error.message,
    };
  }

  if (error instanceof mongoose.Error.CastError) {
    return {
      statusCode: 400,
      code: 'INVALID_IDENTIFIER',
      message: `Invalid value for "${error.path}"`,
    };
  }

  if (isDuplicateKeyError(error)) {
    return {
      statusCode: 409,
      code: 'DUPLICATE_RESOURCE',
      message: 'A resource with the same unique value already exists',
    };
  }

  // Errors from Express middleware (for example malformed JSON bodies)
  // expose a 4xx status. Only client errors are surfaced verbatim.
  const statusCode = getHttpStatusCode(error);
  if (statusCode !== undefined && statusCode < 500) {
    return {
      statusCode,
      code: statusCode === 400 ? 'BAD_REQUEST' : 'REQUEST_ERROR',
      message: error instanceof Error ? error.message : 'Request failed',
    };
  }

  return {
    statusCode: 500,
    code: 'INTERNAL_SERVER_ERROR',
    message: 'An unexpected error occurred',
  };
}

export function createErrorHandler(logger: Logger): ErrorRequestHandler {
  return (error, req, res, _next) => {
    const normalized = normalizeError(error);
    const log = req.log ?? logger;

    if (normalized.statusCode >= 500) {
      log.error({ err: error }, 'Unhandled request error');
    } else {
      log.warn({ err: error }, 'Request failed');
    }

    const body: ErrorBody = {
      error: {
        code: normalized.code,
        message: normalized.message,
      },
    };

    if (normalized.details !== undefined) {
      body.error.details = normalized.details;
    }

    res.status(normalized.statusCode).json(body);
  };
}
