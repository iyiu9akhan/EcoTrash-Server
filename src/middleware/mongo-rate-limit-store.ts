import type { Collection, Db } from 'mongodb';
import {
  configureRateLimitStore,
  type RateLimitResult,
  type RateLimitStore,
} from './rate-limit.js';

export interface RateLimitBucketDocument {
  _id: string;
  count: number;
  resetAt: Date;
}

/**
 * Shared fixed-window store for deployments with more than one instance.
 * One atomic pipeline update creates or increments a bucket, and the TTL index
 * on resetAt removes expired buckets without application work.
 */
export function createMongoRateLimitStore(
  collection: Collection<RateLimitBucketDocument>,
): RateLimitStore {
  return {
    async hit(key, windowMs, now): Promise<RateLimitResult> {
      const current = new Date(now);
      const nextReset = new Date(now + windowMs);

      // The pipeline makes create-vs-increment one atomic operation even when
      // two instances handle the first request of a window concurrently.
      const bucket = await collection.findOneAndUpdate(
        { _id: key },
        [
          {
            $set: {
              count: {
                $cond: [
                  { $gt: ['$resetAt', current] },
                  { $add: [{ $ifNull: ['$count', 0] }, 1] },
                  1,
                ],
              },
              resetAt: {
                $cond: [{ $gt: ['$resetAt', current] }, '$resetAt', nextReset],
              },
            },
          },
        ],
        { upsert: true, returnDocument: 'after' },
      );

      return {
        count: typeof bucket?.count === 'number' ? bucket.count : 1,
        resetAt:
          bucket?.resetAt instanceof Date ? bucket.resetAt.getTime() : nextReset.getTime(),
      };
    },
  };
}

/**
 * Wires the MongoDB-backed store into the rate limiter. Only used when
 * RATE_LIMIT_STORE=mongo is configured; the in-memory default stays for local
 * development and single-instance deployments.
 */
export async function useMongoRateLimitStore(db: Db): Promise<void> {
  const collection = db.collection<RateLimitBucketDocument>('rate_limit_buckets');
  await collection.createIndex({ resetAt: 1 }, { expireAfterSeconds: 0 });
  configureRateLimitStore(createMongoRateLimitStore(collection));
}
