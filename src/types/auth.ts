import type { JWTPayload } from 'jose';

/** Better Auth's `user.id`, treated as an opaque string. */
export type BetterAuthUserId = string;

/** JWT payload after cryptographic verification; `sub` is the Better Auth user id. */
export type VerifiedTokenPayload = JWTPayload & { sub: string };

export interface AuthContext {
  userId: string;
  payload: VerifiedTokenPayload;
}
