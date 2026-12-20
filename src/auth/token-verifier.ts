import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Env } from "../config/env.js";
import type { VerifiedTokenPayload } from "../types/auth.js";

export type TokenVerifier = (
  token: string,
) => Promise<VerifiedTokenPayload | null>;

export interface JwtVerifierOptions {
  betterAuthUrl: string;
  issuer: string;
  audience: string;
}

/**
 * Verifies Bearer JWTs cryptographically against Better Auth's public JWKS.
 *
 * - Verification material: Ed25519 public keys from /api/auth/jwks
 * - Explicit checks: issuer, audience and EdDSA algorithm
 * - Key rotation: jose refetches the JWKS when it sees an unknown `kid`;
 *   Better Auth keeps rotated keys published during its grace period.
 */
export function createJwtVerifier({
  betterAuthUrl,
  issuer,
  audience,
}: JwtVerifierOptions): TokenVerifier {
  const jwks = createRemoteJWKSet(new URL("/api/auth/jwks", betterAuthUrl), {
    timeoutDuration: 5_000,
    cooldownDuration: 30_000,
    cacheMaxAge: 10 * 60_000,
  });

  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, jwks, {
        issuer,
        audience,
        algorithms: ["EdDSA"],
      });

      if (!payload.sub) {
        return null;
      }

      return payload as VerifiedTokenPayload;
    } catch {
      // console.error("JWT verify failed:", error);
      return null;
    }
  };
}

export function createJwtVerifierFromEnv(
  env: Pick<Env, "BETTER_AUTH_URL" | "JWT_ISSUER" | "JWT_AUDIENCE">,
): TokenVerifier {
  return createJwtVerifier({
    betterAuthUrl: env.BETTER_AUTH_URL,
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
  });
}
