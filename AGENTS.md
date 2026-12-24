# EcoTrash-Server - agent guide

## Purpose

Node.js + Express + TypeScript backend for EcoTrash, a Dhaka waste pickup and recycling platform with three roles (ADMIN, OPERATOR, CUSTOMER). Owns auth (Better Auth + JWT), catalogue/areas/centers, collection requests, operator workflow, SSLCommerz payments, notifications, Cloudinary signed uploads, a sandboxed Gemini assistant, and role-scoped MongoDB analytics.

## Tech stack

- Node >= 22, Express 5, TypeScript (ESM, strict)
- MongoDB via Mongoose models in `src/models/` (Better Auth owns its own collections; never model them)
- Better Auth (MongoDB adapter, Google + email/password, JWT plugin with EdDSA JWKS)
- Zod validation on every route; Pino logging with secret redaction; Vitest + Supertest tests

## Folder structure

- `src/index.ts` - bootstrap / serverless handler; `src/app.ts` - Express factory (CORS, helmet, Better Auth handler, routers)
- `src/auth/` - Better Auth config (`better-auth.ts`), JWT verifier (`token-verifier.ts`)
- `src/routes/` - one router per resource, mounted in `src/routes/api.ts` (aliases: `/api/waste-categories`, `/api/areas`, `/api/centers`, `/api/admin/*`, `/api/v1/assistant`, `/api/v1/notifications`)
- `src/models/` - Mongoose schemas; `src/services/` - Cloudinary, Gemini, SSLCommerz, upload intents
- `src/middleware/` - `auth.ts` (`requireAuth` Bearer+JWKS+DB profile, `requireRole`), error handler, rate limits, request logger
- `src/config/env.ts` - Zod env schemas; `src/scripts/` - `seed.ts`, `bootstrap-admin.ts`
- `tests/` - Vitest suites (mocked models; no real DB needed)

## Setup, dev, build, test

```sh
npm install
npm run dev            # tsx watch on PORT (default 5000)
npm run build          # tsc -> dist/
npm start              # node dist/index.js
npm run typecheck      # tsc --noEmit
npm test               # vitest run
npm run seed           # idempotent dev catalogue/areas/centers (never users)
npm run bootstrap:admin # guarded one-time ADMIN promotion (see README)
npm run dev:e2e        # e2e demo seed - ONLY against a disposable test DB
```

Copy `.env.example` to `.env` and fill values locally. Never print or commit secret values.

## Environment variables (names only)

Runtime: `NODE_ENV`, `PORT`, `LOG_LEVEL`, `TRUST_PROXY`, `RATE_LIMIT_STORE`.
Database/auth: `MONGODB_URI`, `FRONTEND_ORIGIN`, `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, `JWT_ISSUER`, `JWT_AUDIENCE`, `JWT_EXPIRES_IN`, `JWT_KEY_ROTATION_INTERVAL_SECONDS`, `JWT_KEY_GRACE_PERIOD_SECONDS`.
Optional integrations: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (together), `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` (together), `CLOUDINARY_FOLDER_ROOT`, `CLOUDINARY_UPLOAD_TTL_SECONDS`, `SSLCOMMERZ_STORE_ID`, `SSLCOMMERZ_STORE_PASS`, `SSLCOMMERZ_STORE_IS_LIVE`, `SSLCOMMERZ_SUCCESS_URL`, `SSLCOMMERZ_FAIL_URL`, `SSLCOMMERZ_CANCEL_URL`, `SSLCOMMERZ_IPN_URL`, `GEMINI_API_KEY`, `GEMINI_MODEL`.
Bootstrap only: `ADMIN_AUTH_USER_ID`, `ADMIN_BOOTSTRAP_SECRET`.

## Auth and role rules

- Roles are exactly `ADMIN`, `OPERATOR`, `CUSTOMER` (`src/types/enums.ts`). Public sign-up (email/password or Google) always creates a CUSTOMER profile via the Better Auth database hook; role is never accepted from request bodies (strict schemas).
- Phone at email/password registration: Better Auth `phone` additional field, validated/normalized in the create hook and copied to `UserProfile`. Google users may have no phone - never block Google sign-in for that.
- `requireAuth` verifies the Bearer JWT (EdDSA via remote JWKS, issuer/audience/algorithm/expiry), then loads the `UserProfile` by `authUserId`; inactive profiles get 403. Role/active state always come from MongoDB, never JWT claims.
- Every private route uses `requireAuth` + `requireRole` and owner-scoped queries (`customerId`/`operatorId = req.user._id`). Cross-owner reads return 404, not 403. Public reads are catalogue-only and active-only.
- Only ADMIN creates OPERATORs (`POST /api/admin/operators`, phone required). First ADMIN comes from `bootstrap:admin` (guarded; promotes an existing auth user, never creates credentials).
- Profile PATCH accepts only `phone`, `profileImage`, `profileImagePublicId`.

## Request and payment status rules

- Request lifecycle: `REQUESTED -> APPROVED -> SCHEDULED -> COLLECTED -> AWAITING_PAYMENT -> PAID -> COMPLETED`, plus `REJECTED` and `CANCELLED` (`statusHistory` records every transition).
- Capture (`POST /operator/collection-requests/:id/collect`) stores actual weights/proof/notes/`collectedAt` and sets `COLLECTED` - no fee yet. Confirm (`POST .../confirm-final-amount`, empty strict body) recomputes `finalAmount = sum(actualWeightKg x unitPriceAtRequest)` from saved snapshots and sets `AWAITING_PAYMENT`. Operators can never send prices or amounts (strict schemas reject them).
- Payment sessions (`POST /api/payments/sslcommerz/session`) are CUSTOMER-owner only and require status `AWAITING_PAYMENT`. Server-side SSLCommerz validation (`val_id`: status, tran_id, amount, currency, store, request ref) is the only path to PAID; frontend success params are never trusted. Unique partial indexes guarantee at most one PAID payment per request and no duplicate transaction processing.
- `paymentStatus` is separate: `UNPAID/PENDING/PAID/FAILED`. Fail/cancel callbacks never downgrade a PAID payment; retry is allowed from UNPAID/FAILED.
- Recycling (`PATCH .../recycling`) requires payment `PAID`; recyclable + non-recyclable must equal actual weight (epsilon). Completion requires every item `PROCESSED`.
- Cancel (customer own, or ADMIN via `/api/admin/collection-requests/:id/cancel`) only from `REQUESTED/APPROVED/SCHEDULED`, enforced by the atomic status filter. Reject requires a saved reason. Reassign only `APPROVED/SCHEDULED` with no `collectedAt`, to an ACTIVE operator.
- Delete rules: categories/areas/centers with references return 409 (deactivate instead); requests with collection/payment history cannot be deleted; unused operators are hard-deleted, operators with records are only deactivated.

## Conventions

- Zod `.strict()` schemas per route; validate ids with `objectIdSchema`; escape user input before RegExp; allowlisted sort fields only.
- Money/weights rounded server-side (`roundMoney`/`roundWeight`); dates Asia/Dhaka.
- Notifications are best-effort writes (`queueNotifications`) - never let one undo a committed transition.
- New model fields must be optional/backward-compatible so existing documents keep working.
- Amounts, prices and fees are always server-derived from stored snapshots.

## Things an agent must not change

- Do not break email/Google login, SSLCommerz payment verification/idempotency, the assistant sandbox (no DB records/prompts injection, server-owned system instruction, key only in env), or the signed Cloudinary upload flow without telling the user first.
- Do not edit/print secrets in `.env`; add new variable names to `.env.example` only.
- Do not delete/reset/seed any real database, create real/sandbox payment transactions, install/upgrade packages, commit or push unless explicitly asked - and get explicit approval (with DB name/host, no password) before any test-DB write.
- Do not fake data, statistics, URLs or credentials. Analytics must stay real MongoDB aggregations scoped by role.
- Never rotate/replace `BETTER_AUTH_SECRET` casually - it encrypts JWKS private keys.
