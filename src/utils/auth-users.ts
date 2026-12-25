import mongoose, { Types } from 'mongoose';

/**
 * Read/write helpers for the Better Auth `user` collection, which owns a
 * person's name and email. Profiles link to it via `authUserId`; the stored
 * `_id` may be a string or (for older rows) an ObjectId, so lookups try both
 * variants. Every helper is best-effort: a missing auth record or database
 * simply yields no identity instead of breaking the caller.
 */
export interface AuthUserIdentity {
  name: string | null;
  email: string | null;
}

function idVariants(authUserId: string): unknown[] {
  const variants: unknown[] = [authUserId];
  if (/^[a-f\d]{24}$/i.test(authUserId)) {
    variants.push(new Types.ObjectId(authUserId));
  }
  return variants;
}

function identityFromRow(row: Record<string, unknown> | null): AuthUserIdentity {
  return {
    name: typeof row?.['name'] === 'string' ? row['name'] : null,
    email: typeof row?.['email'] === 'string' ? row['email'] : null,
  };
}

/** Names/emails keyed by authUserId (as a string) for the given ids. */
export async function getAuthUserIdentities(
  authUserIds: readonly string[],
): Promise<Map<string, AuthUserIdentity>> {
  const identities = new Map<string, AuthUserIdentity>();
  const uniqueIds = [...new Set(authUserIds.filter(Boolean))];
  const db = mongoose.connection.db;
  if (uniqueIds.length === 0 || !db) {
    return identities;
  }

  try {
    const filter = {
      _id: { $in: uniqueIds.flatMap((id) => idVariants(id)) },
    } as never;
    const rows = await db
      .collection('user')
      .find(filter, { projection: { name: 1, email: 1 } })
      .toArray();
    for (const row of rows) {
      identities.set(String(row['_id']), identityFromRow(row as Record<string, unknown>));
    }
  } catch {
    // Best effort: callers fall back to null name/email.
  }
  return identities;
}

/** Auth user ids whose Better Auth name or email matches the pattern. */
export async function findAuthUserIdsByNameOrEmail(
  pattern: RegExp,
): Promise<string[]> {
  const db = mongoose.connection.db;
  if (!db) {
    return [];
  }

  try {
    const rows = await db
      .collection('user')
      .find({ $or: [{ name: pattern }, { email: pattern }] } as never, {
        projection: { _id: 1 },
      })
      .limit(200)
      .toArray();
    return rows.map((row) => String(row['_id']));
  } catch {
    return [];
  }
}

/** Updates the Better Auth user's name. Returns false when no row matched. */
export async function updateAuthUserName(
  authUserId: string,
  name: string,
): Promise<boolean> {
  const db = mongoose.connection.db;
  if (!db) {
    return false;
  }

  try {
    const result = await db
      .collection('user')
      .updateOne({ _id: { $in: idVariants(authUserId) } } as never, {
        $set: { name },
      });
    return result.matchedCount > 0;
  } catch {
    return false;
  }
}
