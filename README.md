# EcoTrash-Server

Backend service for the EcoTrash project: Node.js + Express + TypeScript, with MongoDB via Mongoose.

## Requirements

- Node.js >= 22
- npm
- MongoDB (local or remote)

## Setup

```sh
npm install
```

Create a local `.env` from `.env.example` and fill in the values:

| Variable          | Required | Default       | Description                                        |
| ----------------- | -------- | ------------- | -------------------------------------------------- |
| `NODE_ENV`        | no       | `development` | `development`, `test` or `production`              |
| `PORT`            | no       | `5000`        | HTTP port (1-65535)                                 |
| `LOG_LEVEL`       | no       | `info`        | Pino level (`fatal` ... `trace`, or `silent`)       |
| `FRONTEND_ORIGIN` | yes      | -             | CORS + trusted auth origin, `http://localhost:3000` |
| `MONGODB_URI`     | yes      | -             | `mongodb://` or `mongodb+srv://` connection string  |
| `BETTER_AUTH_URL` | yes      | -             | Public backend URL, `http://localhost:5000`         |
| `BETTER_AUTH_SECRET` | yes   | -             | 32+ char secret (also encrypts JWKS private keys)   |
| `GOOGLE_CLIENT_ID` | for Google | -         | Google OAuth client id                             |
| `GOOGLE_CLIENT_SECRET` | for Google | -     | Google OAuth client secret                         |
| `JWT_ISSUER`      | yes      | -             | JWT `iss` claim, `http://localhost:5000`            |
| `JWT_AUDIENCE`    | yes      | -             | JWT `aud` claim, `ecotrash-api`                     |
| `JWT_EXPIRES_IN`  | no       | `15m`         | Access-token lifetime                              |
| `JWT_KEY_ROTATION_INTERVAL_SECONDS` | no | 30 days | JWKS signing-key rotation interval              |
| `JWT_KEY_GRACE_PERIOD_SECONDS` | no | 1 day       | How long rotated keys stay published             |

Environment variables are validated with Zod at startup. If a required variable
is missing or malformed, the process prints every issue and exits with code 1.

## Scripts

| Script              | Description                                  |
| ------------------- | -------------------------------------------- |
| `npm run dev`       | Development server with watch mode (`tsx`)    |
| `npm run typecheck` | Strict TypeScript check without emitting     |
| `npm test`          | Run the test suite once (`vitest`)            |
| `npm run test:watch`| Run tests in watch mode                      |
| `npm run build`     | Compile to `dist/`                           |
| `npm start`         | Run the compiled server (`dist/index.js`)     |
| `npm run seed`      | Idempotent development seed data             |
| `npm run bootstrap:admin` | Guarded one-time ADMIN bootstrap       |

## Endpoints

| Method | Path                    | Description                                              |
| ------ | ----------------------- | -------------------------------------------------------- |
| GET    | `/health`               | Liveness: process is up                                  |
| GET    | `/ready`                | Readiness: MongoDB is connected and responds to a ping   |
| ALL    | `/api/auth/*`           | Better Auth (sign-up, sign-in, Google callback, token, JWKS) |
| GET    | `/api/me`               | Current profile; requires `Authorization: Bearer <JWT>`  |
| POST   | `/api/admin/operators`  | Create an OPERATOR; requires an ADMIN Bearer token        |

Readiness returns `503` with a JSON body when the database is unavailable.

## Authentication and authorization

Better Auth runs at `http://localhost:5000` with the MongoDB adapter. Google
OAuth must use the callback `http://localhost:5000/api/auth/callback/google`.
`FRONTEND_ORIGIN=http://localhost:3000` is both the CORS origin (with
credentials) and the Better Auth trusted origin.

Access tokens are Better Auth JWTs:

- **Claims**: explicit issuer (`JWT_ISSUER`), audience (`JWT_AUDIENCE`) and
  expiry (`JWT_EXPIRES_IN`, default 15 minutes).
- **Signing/verification material**: asymmetric Ed25519 key pairs managed by
  Better Auth in the `jwks` collection. Private keys are encrypted with
  `BETTER_AUTH_SECRET`; public keys are served at `/api/auth/jwks`.
- **Key rotation**: keys rotate every
  `JWT_KEY_ROTATION_INTERVAL_SECONDS` (default 30 days) and stay published for
  `JWT_KEY_GRACE_PERIOD_SECONDS` (default 1 day). Do not change
  `BETTER_AUTH_SECRET` without clearing/re-encrypting the `jwks` keys.
- **Verification**: the API middleware verifies the Bearer token with `jose`
  (EdDSA, issuer, audience, expiry) against the JWKS, then loads the linked
  `UserProfile` from MongoDB. Role and active state always come from that
  database record - never from JWT claims or client state.

Public sign-up (email/password or Google) always creates a `CUSTOMER`
`UserProfile` through a Better Auth database hook. OPERATOR accounts can only
be created by an ADMIN through the server endpoint, and the first ADMIN comes
from the guarded bootstrap script below.

## Data models

Mongoose models and their TypeScript types live in `src/models/`:

| Model               | Purpose                                                              |
| ------------------- | -------------------------------------------------------------------- |
| `UserProfile`       | App-side linkage to a Better Auth user: role, phone, assignments     |
| `WasteCategory`     | Category name, description, required image, price per kg, active flag|
| `ServiceArea`       | Named service region with a unique code                              |
| `RecyclingCenter`   | Center address/contacts, service area, accepted categories           |
| `CollectionRequest` | Request lifecycle, payment status and immutable item snapshots       |
| `Payment`           | Payment amount, currency, status, provider references                |
| `Notification`      | Per-user messages with read state and related entity references      |

`CollectionRequest.items` embeds immutable snapshots (`categoryId`, `categoryName`,
`unitPriceAtRequest`, `estimatedWeightKg`, `description`, `wasteImage`) so later
category edits never rewrite history. Processing fields (`actualWeightKg`,
`recyclableWeightKg`, `nonRecyclableWeightKg`, `recyclingCenterId`,
`processingNotes`, `processingStatus`) remain updatable.

Schema-level rules include non-empty item arrays, weight consistency, payment
status versus request status, required lifecycle dates, positive payment
amounts, and read-state handling for notifications. Compound indexes cover the
main query paths (customer/status/payment/center lookups).

### Better Auth ownership

Better Auth owns its authentication collections (`user`, `session`, `account`,
`verification`) and the JWT plugin owns `jwks`. This project defines no
Mongoose models for them and never writes credentials. `UserProfile.authUserId`
stores the Better Auth `user.id` as the only link between auth identity and
application data.

## Seeding development data

```sh
npm run seed
```

The seed is idempotent: categories are keyed by name, areas and centers by code,
and existing documents are never overwritten (`$setOnInsert`). It creates sample
categories, service areas and recycling centers only - never an admin user. In
production it refuses to run unless forced:

```sh
npm run seed -- --force
```

## One-time admin bootstrap

Admin creation is intentionally separate from seeding. Better Auth must own the
auth record, so the person first signs up through Better Auth, then the script
links that existing auth user to a `UserProfile` with role `ADMIN`.

The script is guarded three ways: a `--confirm` flag plus a 32+ character
`ADMIN_BOOTSTRAP_SECRET`, an explicit Better Auth user id, and a refusal if any
ADMIN profile already exists.

```powershell
$env:ADMIN_AUTH_USER_ID="<better-auth-user-id>"
$env:ADMIN_BOOTSTRAP_SECRET="<random-secret-at-least-32-chars>"
npm run bootstrap:admin -- --confirm
```

Alternatively pass `--auth-user-id=<id>` instead of the environment variable.
The script never creates auth credentials or a Better Auth user.

## Structure

```
src/
  index.ts                 Bootstrap, HTTP server, graceful shutdown
  app.ts                   Express app factory (CORS, Better Auth, routes, errors)
  auth/
    better-auth.ts         Better Auth + MongoDB adapter + Google/email-password + JWT
    token-verifier.ts      JWKS Bearer-token verification with jose
  config/env.ts            Typed environment schemas and loaders
  db/mongoose.ts           Connection lifecycle, status and readiness ping
  errors/app-error.ts      Operational error type
  middleware/
    auth.ts                requireAuth (DB-backed) and requireRole guards
    error-handler.ts       Centralized error handling and 404 handler
    request-logger.ts      HTTP request logging (pino-http)
  models/                  Mongoose models and TypeScript domain types
  routes/
    api.ts                 /api/me and ADMIN-only operator creation
    health.ts              Health and readiness endpoints
  scripts/
    seed.ts                Idempotent development seed data
    bootstrap-admin.ts     Guarded one-time ADMIN bootstrap
  types/
    auth.ts                Auth context and token types
    enums.ts               Exact specification enums
    express.d.ts           Request augmentation for verified user/auth
  utils/logger.ts          Pino logger with secret redaction
tests/                     Vitest + Supertest tests
```

## Notes

- CORS is restricted to `FRONTEND_ORIGIN` (`http://localhost:3000`) with
  credentials enabled; other browser origins receive no CORS headers.
- Request logs are JSON (Pino) with authorization headers, cookies, passwords,
  tokens and the MongoDB URI redacted.
- `SIGINT`/`SIGTERM` stop accepting connections, close MongoDB and exit; a
  10-second timeout forces exit.
- The frontend runs on port 3000 and this API on port 5000.
