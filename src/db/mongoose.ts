import mongoose from 'mongoose';
import type { Db, MongoClient } from 'mongodb';
import type { Logger } from 'pino';

const PING_TIMEOUT_MS = 1_000;

export type DatabaseStatus =
  | 'disconnected'
  | 'connected'
  | 'connecting'
  | 'disconnecting'
  | 'uninitialized';

const READY_STATES: Readonly<Record<number, DatabaseStatus>> = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting',
  99: 'uninitialized',
};

let listenersRegistered = false;

export function getDatabaseStatus(): DatabaseStatus {
  return READY_STATES[mongoose.connection.readyState] ?? 'uninitialized';
}

export function isDatabaseConnected(): boolean {
  return mongoose.connection.readyState === 1;
}

/** The native MongoDB Db, shared with Better Auth's MongoDB adapter. */
export function getDatabase(): Db {
  const db = mongoose.connection.db;
  if (!db) {
    throw new Error('MongoDB is not connected');
  }
  return db;
}

export function getMongoClient(): MongoClient {
  return mongoose.connection.getClient();
}

/**
 * Readiness probe: connected state plus a short ping so a wedged
 * connection is reported as not ready instead of hanging the endpoint.
 */
export async function isDatabaseReady(): Promise<boolean> {
  const db = mongoose.connection.db;

  if (!isDatabaseConnected() || db === undefined) {
    return false;
  }

  try {
    await Promise.race([
      db.admin().ping(),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error('Database ping timed out')), PING_TIMEOUT_MS).unref();
      }),
    ]);
    return true;
  } catch {
    return false;
  }
}

function registerConnectionEvents(logger: Logger): void {
  if (listenersRegistered) {
    return;
  }
  listenersRegistered = true;

  mongoose.connection.on('connected', () => {
    logger.info('MongoDB connected');
  });
  mongoose.connection.on('disconnected', () => {
    logger.warn('MongoDB disconnected');
  });
  mongoose.connection.on('reconnected', () => {
    logger.info('MongoDB reconnected');
  });
  mongoose.connection.on('error', (error) => {
    logger.error({ err: error }, 'MongoDB connection error');
  });
}

/**
 * Serverless invocations reuse the same module instance while the function
 * stays warm. Caching the in-flight connection attempt means concurrent
 * requests share one MongoDB connection instead of opening one each.
 */
let connectionAttempt: Promise<void> | undefined;

export function connectToDatabase(uri: string, logger: Logger): Promise<void> {
  registerConnectionEvents(logger);
  mongoose.set('strictQuery', true);

  if (mongoose.connection.readyState === 1) {
    return Promise.resolve();
  }

  // Reuse an in-flight attempt, but start a fresh one after a disconnect so a
  // previously resolved attempt is never mistaken for a live connection.
  if (connectionAttempt === undefined || mongoose.connection.readyState === 0) {
    let attempt: Promise<void>;
    attempt = mongoose
      .connect(uri, {
        maxPoolSize: 10,
        serverSelectionTimeoutMS: 5_000,
      })
      .then(() => undefined)
      .catch((error: unknown) => {
        // Let the next invocation retry after a failed cold start.
        if (connectionAttempt === attempt) {
          connectionAttempt = undefined;
        }
        throw error;
      });
    connectionAttempt = attempt;
  }

  return connectionAttempt;
}

export async function disconnectFromDatabase(logger: Logger): Promise<void> {
  connectionAttempt = undefined;

  if (mongoose.connection.readyState === 0) {
    return;
  }

  await mongoose.disconnect();
  logger.info('MongoDB connection closed');
}
