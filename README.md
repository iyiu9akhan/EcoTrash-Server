# EcoTrash-Server

Backend service for the EcoTrash project: Node.js + Express + TypeScript, with MongoDB via Mongoose.

- Live backend: https://ecotrash-server.vercel.app
- Live frontend: https://ecotrash-client.vercel.app
- Repository: https://github.com/iyiu9akhan/EcoTrash-Server

Demo accounts (created by `npm run dev:e2e` against a disposable database; demo only):

| Role | Email | Password |
| ---- | ----- | -------- |
| Admin | `test.admin@ecotrash.local` | `EcoTrash#2026` |
| Operator | `test.operator1@ecotrash.local` | `EcoTrash#2026` |
| Customer | `test.customer1@ecotrash.local` | `EcoTrash#2026` |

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
| `TRUST_PROXY`     | no       | `1` in production, `false` otherwise | Express `trust proxy` value for real client IPs behind a reverse proxy: `true`/`false`, a hop count, `loopback`/`linklocal`/`uniquelocal`, or a subnet list |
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
| `CLOUDINARY_CLOUD_NAME` | for uploads | -        | Cloudinary cloud name                              |
| `CLOUDINARY_API_KEY` | for uploads | -           | Cloudinary API key (server only)                    |
| `CLOUDINARY_API_SECRET` | for uploads | -        | Cloudinary API secret (server only)                 |
| `CLOUDINARY_FOLDER_ROOT` | no | `ecotrash` | Root folder for every signed upload             |
| `CLOUDINARY_UPLOAD_TTL_SECONDS` | no | `300` | How long an upload authorization stays valid    |
| `GEMINI_API_KEY` | for the assistant | - | Server-only Gemini API key (never a `NEXT_PUBLIC_*` value) |
| `GEMINI_MODEL` | for the assistant | - | Gemini model name; never hardcoded in the server |
| `SSLCOMMERZ_STORE_ID` | for payments | - | SSLCommerz store id (server only) |
| `SSLCOMMERZ_STORE_PASS` | for payments | - | SSLCommerz store password (server only) |
| `SSLCOMMERZ_STORE_IS_LIVE` | no | `false` | `false` = sandbox gateway |
| `SSLCOMMERZ_SUCCESS_URL` | for payments | - | Public backend callback URL for successful payments |
| `SSLCOMMERZ_FAIL_URL` | for payments | - | Public backend callback URL for failed payments |
| `SSLCOMMERZ_CANCEL_URL` | for payments | - | Public backend callback URL for cancelled payments |
| `SSLCOMMERZ_IPN_URL` | for payments | - | Public backend IPN callback URL |

The three Cloudinary credentials are optional as a group: the server starts
without them (uploads return `503 UPLOAD_NOT_CONFIGURED`), but setting only one
or two is a configuration error. The API secret never reaches the browser;
only the public API key and a short-lived signature do.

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

## Deploying to Vercel

The project root for the Vercel project is `EcoTrash-Server/`.

- `vercel.json` runs `npm run build` and rewrites every request to the
  serverless adapter in `api/index.ts`, which re-exports the Express handler
  from `dist/index.js`.
- `src/index.ts` exports the handler as its default export. It only calls
  `app.listen` when `VERCEL` is not set, so local development keeps the normal
  long-running server and graceful shutdown.
- The Express app is created lazily once per function instance, and
  `src/db/mongoose.ts` caches the MongoDB connection attempt so warm
  invocations and concurrent requests reuse one connection.
- Configure the variables from `.env.example` in the Vercel project settings.
  Set `BETTER_AUTH_URL` and `JWT_ISSUER` to the deployed HTTPS URL and
  `FRONTEND_ORIGIN` to the deployed frontend origin.
- Set `RATE_LIMIT_STORE=mongo` on multi-instance deployments so custom
  rate-limit buckets are shared across serverless instances.

## Endpoints

All API routes are under `/api`. Reads of catalogue data are public; writes
require a Bearer JWT and the role listed below.

| Method | Path | Access | Description |
| ------ | ---- | ------ | ----------- |
| GET | `/health` | public | Liveness: process is up |
| GET | `/ready` | public | Readiness: MongoDB is connected and responds to a ping |
| ALL | `/api/auth/*` | public | Better Auth (sign-up, sign-in, Google callback, token, JWKS) |
| GET | `/api/me`, `/api/profile` | signed in | Current profile |
| PATCH | `/api/me`, `/api/profile` | signed in | Update phone and/or validated profile image |
| GET | `/api/categories` | public | Active categories only, minimal projection (`q`, `page`, `limit`) |
| GET | `/api/categories/active` | public | Active categories only |
| GET | `/api/categories/:id` | public | One active category |
| POST | `/api/categories` | ADMIN | Create a category (validated image required) |
| PATCH | `/api/categories/:id` | ADMIN | Update a category |
| DELETE | `/api/categories/:id` | ADMIN | Delete an unreferenced category |
| GET | `/api/service-areas` | public | Active service areas only (`q`, `page`, `limit`) |
| GET | `/api/service-areas/active` | public | Active, selectable areas |
| GET | `/api/service-areas/:id` | public | One active service area |
| POST/PATCH/DELETE | `/api/service-areas[/:id]` | ADMIN | Service area administration |
| GET | `/api/recycling-centers` | public | Active centers, minimal projection (`serviceAreaId`, `categoryId`, `q`) |
| GET | `/api/recycling-centers/active` | public | Active centers |
| GET | `/api/recycling-centers/:id` | public | One active center |
| POST/PATCH/DELETE | `/api/recycling-centers[/:id]` | ADMIN | Recycling center administration |
| GET | `/api/collection-requests` | signed in | Own pickup requests only (`status`, `q`, `sort`, `order`, `page`, `limit`) |
| POST | `/api/collection-requests` | CUSTOMER | Submit a pickup request; server computes snapshots and saved price |
| GET | `/api/collection-requests/summary` | signed in | Own request counts, saved value and paid total |
| GET | `/api/collection-requests/:id` | owner | One own request with items and status timeline |
| POST | `/api/collection-requests/:id/cancel` | CUSTOMER owner | Cancel only while REQUESTED, APPROVED or SCHEDULED |
| GET | `/api/operator/collection-requests` | OPERATOR (own) / ADMIN | Assigned queue (`status`, `q`, `serviceAreaId`, `sort`, `order`, `page`, `limit`) |
| GET | `/api/operator/collection-requests/summary` | OPERATOR (own) / ADMIN | Assigned counts and BDT totals |
| GET | `/api/operator/collection-requests/:id` | assigned OPERATOR / ADMIN | One assigned request with customer context |
| POST | `/api/operator/collection-requests/:id/schedule` | assigned OPERATOR | Confirm the Dhaka date/time and set SCHEDULED |
| POST | `/api/operator/collection-requests/:id/collect` | assigned OPERATOR | Capture actual kg, proof and notes; sets status COLLECTED |
| POST | `/api/operator/collection-requests/:id/confirm-final-amount` | assigned OPERATOR | Server computes finalAmount = Σ(actual × saved unit price); sets AWAITING_PAYMENT |
| GET | `/api/payments` | signed in | Own payment history (`status`, `q`, `sort`, `order`, `page`, `limit`) |
| GET | `/api/payments/:id` | owner | One own payment record |
| POST | `/api/payments/sslcommerz/session` | CUSTOMER owner | Create a gateway session; the amount always comes from the request |
| POST | `/api/payments/sslcommerz/{success,ipn}` | gateway callback | Validate with SSLCommerz and finalize PAID (idempotent) |
| POST | `/api/payments/sslcommerz/{fail,cancel}` | gateway callback | Audit-only; never downgrades a payment |
| GET | `/api/analytics` | signed in | Role-scoped dashboard analytics (`from`, `to` as Dhaka days) |
| GET | `/api/admin/overview` | ADMIN | Platform metrics: requests by status, operators, catalogue counts |
| GET | `/api/admin/collection-requests` | ADMIN | All requests (`q`, `status`, `paymentStatus`, `serviceAreaId`, `operatorId`, `sort`, `order`, `page`, `limit`) |
| GET | `/api/admin/collection-requests/:id` | ADMIN | One request with customer and operator context |
| POST | `/api/admin/collection-requests/:id/approve` | ADMIN | Assign an ACTIVE operator and set APPROVED |
| POST | `/api/admin/collection-requests/:id/reject` | ADMIN | Reject with a required reason |
| POST | `/api/admin/collection-requests/:id/reassign` | ADMIN | Reassign to another ACTIVE operator before collection |
| POST | `/api/admin/collection-requests/:id/cancel` | ADMIN | Cancel before collection (REQUESTED/APPROVED/SCHEDULED only) |
| POST/DELETE | `/api/admin/collection-requests/:id/weight-override` | ADMIN | Approve or revoke a collection weight guardrail override |
| DELETE | `/api/admin/collection-requests/:id` | ADMIN | Delete only when there is no collection or payment history |
| GET | `/api/admin/operators` | ADMIN | Paginated operators (`isActive`, assignments, `q`, `sort`) |
| GET | `/api/admin/operators/:id` | ADMIN | One operator with collection statistics and recent assigned requests |
| POST | `/api/admin/operators` | ADMIN | Create an OPERATOR auth user + profile (phone required) |
| PATCH | `/api/admin/operators/:id` | ADMIN | Update phone/assignments/active state |
| DELETE | `/api/admin/operators/:id` | ADMIN | Delete an unused operator; deactivate one with collection records |
| POST | `/api/uploads/signature` | role per use case | Authorize and sign one Cloudinary upload |
| POST | `/api/uploads/complete` | owner of the intent | Validate the stored asset and attach it |
| POST | `/api/v1/assistant/chat` (alias `/api/assistant/chat`) | signed in | General recycling assistant; per-user rate limited |
| GET | `/api/notifications` (alias `/api/v1/notifications`) | signed in | Own notifications (`isRead`, `type`, `page`, `limit`) plus unread count |
| PATCH | `/api/notifications/read-all` | signed in | Mark every own unread notification read |
| PATCH | `/api/notifications/:id/read` | owner | Mark one own notification read |

Convenience aliases are mounted for the same routers: `/api/areas` for service
areas, `/api/centers` for recycling centers, `/api/waste-categories` for
categories, and the same resources under `/api/admin/*`. `/api/operators` is an
alias of `/api/admin/operators`. The `/api/admin/*` catalogue aliases require
ADMIN even for reads; the non-admin aliases keep their public reads.

Admin list endpoints accept an allowlisted `sort` field plus `order=asc|desc`
and cap `limit` at 100. Operator `q` searches the profile fields the server owns
(phone and auth user id); names and emails live in Better Auth.

Readiness returns `503` with a JSON body when the database is unavailable.
Deleting a service area, recycling center or category that is still referenced
returns `409`; deactivate it with `PATCH { "isActive": false }` instead.

## Signed Cloudinary uploads

The browser never receives the Cloudinary API secret. Every image follows the
same server-authorized flow:

1. `POST /api/uploads/signature` with
   `{ purpose, mimeType, sizeBytes, targetId?, itemIndex? }`.
   The server authenticates the user, authorizes the use case, validates the
   declared MIME type and size, and generates the folder and public id itself:
   `ecotrash/<use-case>/<owner-profile-id>/<random-uuid>`. It returns a
   short-lived signature plus the exact upload parameters.
2. The client uploads the file directly to Cloudinary with that signature.
3. `POST /api/uploads/complete` with `{ publicId }` (or `{ assetId }`).
   The server looks up the intent by public id **and owner**, fetches the
   asset metadata from Cloudinary's Admin API, and verifies the public id,
   resource type, format, byte size and delivery URL. Only then is the intent
   claimed atomically and the canonical `secure_url`/`public_id` persisted.

Use cases and their roles:

| Purpose | Roles | Size limit |
| ------- | ----- | ---------- |
| `WASTE_CATEGORY_IMAGE` | ADMIN | 5 MB |
| `CUSTOMER_PROFILE_IMAGE` | CUSTOMER | 2 MB |
| `OPERATOR_PROFILE_IMAGE` | OPERATOR, ADMIN | 2 MB |
| `WASTE_ITEM_IMAGE` | CUSTOMER, OPERATOR, ADMIN | 5 MB |
| `COLLECTION_PROOF_IMAGE` | OPERATOR, ADMIN | 10 MB |

Allowed formats are JPEG, PNG and WebP. Waste-item uploads may target a
collection request item owned by the customer or assigned to the operator;
proof images require the assigned operator (or an ADMIN). A signature can be
completed once, expires after `CLOUDINARY_UPLOAD_TTL_SECONDS`, and can never
name a folder or public id chosen by the client. Resource endpoints accept an
image only as a validated upload public id (or an exact URL previously stored
by such an upload), never as an arbitrary remote URL.

The signature allows the client to upload bytes directly, so the size limit is
double-checked against Cloudinary's stored metadata at completion; an asset
that fails validation is best-effort deleted. Two Cloudinary-side settings are
still required: configure the upload preset/account with the same JPEG/PNG/
WebP allowlist and a maximum file size, and schedule cleanup of abandoned
`<root>/<purpose>/<owner>/` assets (an upload can be performed without ever
being completed).

## Customer pickup requests

`POST /api/collection-requests` accepts only customer-owned intent: items (an
active category id, estimated kg, optional description and a validated waste
image), an active service area, pickup address, preferred Dhaka date/window and
optional instructions. The body is strict: customer ids, operator, status,
saved price, fee and payment fields are rejected. The server:

- allocates a unique human-readable request number (`ET-YYMMDD-XXXXXX`),
- snapshots the current category name and Admin price per kg into each item,
- computes the saved-price estimate in BDT from those snapshots,
- stores a customer snapshot (profile id, auth user id, name/email from the
  verified token, phone),
- initializes `REQUESTED` + `UNPAID` and the first status-timeline entry.

Customers can only list, read and cancel their own requests. Cancellation is
accepted only in `REQUESTED`, `APPROVED` or `SCHEDULED`; the status filter is
part of the atomic update, so a collection that has already started can never
be cancelled. An ADMIN can cancel any request in those same pre-collection
states via `POST /api/admin/collection-requests/:id/cancel`. Payment history is likewise scoped to the authenticated customer.

## Operator collection workflow

Operator endpoints live under `/api/operator/collection-requests`. Reads accept
`OPERATOR` and `ADMIN`, but every query for an operator is filtered by
`operatorId = authenticated operator`: another operator's request is answered
with `404`, never with data. Scheduling and collection capture are `OPERATOR`
only and repeat the same ownership filter inside the atomic update.

- **Schedule**: `POST /:id/schedule` accepts `scheduledDate` (`YYYY-MM-DD`) and
  `scheduledTime` (`HH:mm`), interpreted in Asia/Dhaka. Only an assigned
  `APPROVED` request can move to `SCHEDULED`; invalid states return `409`. The
  transition appends to the status timeline and notifies the customer.
- **Capture**: `POST /:id/collect` accepts exactly one positive
  `actualWeightKg` per material already on the request (unknown, missing or
  duplicate categories are rejected), an optional validated
  `COLLECTION_PROOF_IMAGE`, notes and an optional ISO `collectedAt`. The body is
  strict: saved per-kg prices, line totals and `finalAmount` are rejected.
  Capture persists the actual weights and sets the request status to
  `COLLECTED` (no fee yet).
- **Fee**: `POST /:id/confirm-final-amount` (assigned OPERATOR, empty strict
  body) recomputes `Σ(actual kg × unitPriceAtRequest)` from the immutable
  snapshots saved on the request, rounds once to BDT, persists `finalAmount`,
  appends `AWAITING_PAYMENT` to the timeline, and notifies the customer that
  payment is due. The operator can never type or override the fee, and no
  payment session can be created while the request is still `COLLECTED`.
- **Weight guardrail**: a captured weight may exceed the customer's estimate by
  at most the larger of 10x or +25 kg per material. Beyond that the API returns
  `422 WEIGHT_OUT_OF_BOUNDS` and writes no fee. An ADMIN can approve or revoke
  an override on `/api/admin/collection-requests/:id/weight-override` from the
  request screen; the reason is copied into the status history when the
  collection is captured.
- The actual `collectedAt` timestamp is recorded when capture happens; it is
  not blocked by the planned slot, because an operator can arrive early or
  late. Proof-image signatures require the request to be assigned to the
  authenticating operator (ADMIN excepted).

## Role-scoped analytics

`GET /api/analytics` powers every dashboard with one response built from eight
MongoDB aggregation pipelines:

| View | Source |
| ---- | ------ |
| Total collected waste by category | `items.actualWeightKg` grouped by category |
| Recyclable vs non-recyclable | `items.recyclableWeightKg` / `items.nonRecyclableWeightKg`, plus the unclassified remainder |
| Monthly collection stats | actual kg per `collectedAt` month (Asia/Dhaka) |
| Monthly requests | request count per `createdAt` month (Asia/Dhaka) |
| Monthly revenue | `Payment.status = PAID` with a `paidAt` timestamp only |
| Area-wise collection | actual kg grouped by `serviceAreaId` |
| Recycling-center performance | recyclable/non-recyclable kg and processed items per center |
| Request-status distribution | every request grouped by `status` |

Ownership scoping is derived from the authenticated `UserProfile`, never from
query input: a CUSTOMER is matched on `customerId`, an OPERATOR on `operatorId`
(and operator revenue joins payments to only those assigned requests), and an
ADMIN aggregates platform-wide. Waste totals always sum actual collected
weights - `estimatedWeightKg` is never used. Optional `from`/`to` parameters are
validated Dhaka calendar days applied to request `createdAt` and payment
`paidAt`.

## Recycling assistant

`POST /api/v1/assistant/chat` (alias `POST /api/assistant/chat`) is an
authenticated, per-user rate-limited gateway to Gemini. `GEMINI_API_KEY` and
`GEMINI_MODEL` are read only on the server: the key travels in the
`x-goog-api-key` header, never in a URL, prompt, log or browser payload, and the
model name is never hardcoded. The frontend only ever receives `{ reply }` or a
safe `{ error: { code, message } }` body.

The body is strict: `{ message: string (1-2000 chars), history?: [{ role:
"user" | "assistant", content: string }] }` with at most 16 history turns and
12,000 total characters. The server owns the system instruction, merges
consecutive turns and rejects a client-supplied `system` role, so the browser
cannot change the assistant's rules.

The assistant is scoped to general recycling help: waste categories, recycling
processes, accepted materials, pickup-request steps and waste-reduction tips.
Its system instruction forbids inventing or claiming access to customer
records, request statuses, payment data, collection records or database
statistics, and directs users to the relevant dashboard pages instead. No
MongoDB records are ever placed in a Gemini prompt. Missing configuration,
provider timeouts, provider rate limits and upstream failures are mapped to
`503 ASSISTANT_NOT_CONFIGURED`, `504 ASSISTANT_TIMEOUT`,
`429 ASSISTANT_RATE_LIMITED` and `502 ASSISTANT_PROVIDER_ERROR` without stack
traces or secrets.

## In-app notifications

Notifications are MongoDB documents owned by one `UserProfile` (`userId`) and
are created best-effort across the workflow: request submitted, approved,
rejected, pickup scheduled, collection captured, payment confirmed and
recycling completed. The API is strictly owner-scoped from the authenticated
profile:

- `GET /api/notifications` returns only the caller's records with pagination,
  an optional `isRead`/`type` filter and the caller's total unread count.
- `PATCH /api/notifications/:id/read` includes `userId` in the atomic update;
  another user's id is answered with `404 NOTIFICATION_NOT_FOUND`.
- `PATCH /api/notifications/read-all` only touches the caller's unread records.

Every notification route is also mounted under `/api/v1/notifications`.

The frontend polls these endpoints over normal HTTP (no WebSockets), shows a
header bell with an unread badge, a notifications page with filters and empty
states, and optimistic mark-as-read actions.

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
`UserProfile` through a Better Auth database hook. Email/password registration
collects a required phone number (Better Auth `phone` additional field,
validated and normalized in the create hook, then copied to the profile);
Google users have no phone until they add one in their profile, so Google
sign-in is never blocked. OPERATOR accounts can only
be created by an ADMIN through the server endpoint (phone required), and the first ADMIN comes
from the guarded bootstrap script below.

Email/password sign-in does not require a verified address: no email provider
is part of the project requirements. Account linking is still explicit:
Google is the only trusted provider, and `requireLocalEmailVerified` stops an
unverified, attacker-registered row from being claimed by the victim's OAuth
sign-in.

Session cookies are HttpOnly, `Secure` on HTTPS, `SameSite=None` in production
(frontend and API are different `*.vercel.app` hosts), `Path=/` and host-only
(no `Domain`). CSRF protection therefore depends on Better Auth's Origin
checks, so `FRONTEND_ORIGIN` must stay exact.

## Data models

Mongoose models and their TypeScript types live in `src/models/`:

| Model               | Purpose                                                              |
| ------------------- | -------------------------------------------------------------------- |
| `UserProfile`       | App-side linkage to a Better Auth user: role, phone, assignments     |
| `WasteCategory`     | Category name, description, optional accepted-waste examples, required image, price per kg, active flag|
| `ServiceArea`       | Named service region with a unique code and optional city/district |
| `RecyclingCenter`   | Center address/contacts, service area, accepted categories           |
| `CollectionRequest` | Request lifecycle, request number, saved price, payment status, customer/status history and immutable item snapshots |
| `Payment`           | Payment amount, currency, status, provider references                |
| `Notification`      | Per-user messages with read state and related entity references      |
| `UploadIntent`      | Owner-scoped Cloudinary signature, expected public id and validated asset metadata |

`CollectionRequest.items` embeds immutable snapshots (`categoryId`, `categoryName`,
`unitPriceAtRequest`, `estimatedWeightKg`, `description`, `wasteImage`) so later
category edits never rewrite history. Processing fields (`actualWeightKg`,
`recyclableWeightKg`, `nonRecyclableWeightKg`, `recyclingCenterId`,
`processingNotes`, `processingStatus`) remain updatable. Admin review adds
`operatorId`, `operatorAssignedAt`, `approvedAt`, `rejectedAt` and
`rejectionReason`; each transition appends to `statusHistory` and queues
`Notification` records for the customer and affected operator.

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
and no record is ever duplicated. Categories are insert-only (`$setOnInsert`).
Service areas keep their existing `_id` (and any references to it) while their
Dhaka-localized name and description are refreshed; recycling centers keep their
code, links, capacity and `acceptedCategoryIds` while their address and contact
email are refreshed. It creates sample categories, service areas and recycling
centers only - never an admin user.

Sample recycling centers (Dhaka):

| Code | Address | Contact |
| --- | --- | --- |
| `RC-CENTRAL` | 27 Motijheel Commercial Area, Dhaka 1000 | `central@ecotrash.example` |
| `RC-NORTH` | 42 Tejgaon Industrial Area, Dhaka 1208 | `north@ecotrash.example` |
| `RC-SOUTH` | 18 Satmasjid Road, Mohammadpur, Dhaka 1207 | `south@ecotrash.example` |

In production it refuses to run unless forced:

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
api/
  index.ts                 Vercel serverless adapter re-exporting dist/index.js
vercel.json                Build command and catch-all rewrite to the adapter
src/
  index.ts                 Bootstrap, exported serverless handler, HTTP server, graceful shutdown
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
    rate-limit.ts          Small per-user/IP fixed-window limiter
    request-logger.ts      HTTP request logging (pino-http)
  models/                  Mongoose models and TypeScript domain types
    upload-intent.ts       Server-authorized Cloudinary upload records
  routes/
    api.ts                 Mounts the API routers and resource aliases
    admin-overview.ts      ADMIN platform metrics
    admin-collection-requests.ts ADMIN request review, assignment and guarded deletion
    analytics.ts           Role-scoped dashboard aggregation pipelines
    assistant.ts           Gemini recycling assistant endpoint and prompt limits
    categories.ts          Waste category catalogue + administration
    collection-requests.ts Customer pickup requests, summary and cancellation
    notifications.ts       Owner-scoped in-app notification list and read state
    operator-collection-requests.ts Operator queue, schedule and collection capture
    payments.ts            Customer-scoped payment history
    service-areas.ts       Service area (active-area) administration
    recycling-centers.ts   Recycling center administration
    profile.ts             /api/me and /api/profile
    operators.ts           ADMIN-only operator administration
    uploads.ts             Signed Cloudinary upload + completion
    health.ts              Health and readiness endpoints
  services/
    cloudinary.ts          Upload policies, signing, URL and asset validation
    gemini.ts              Server-only Gemini config, system instruction and REST client
    upload-intents.ts      Resolves client image references to completed uploads
  scripts/
    seed.ts                Idempotent development seed data
    bootstrap-admin.ts     Guarded one-time ADMIN bootstrap
  types/
    auth.ts                Auth context and token types
    enums.ts               Exact specification enums
    express.d.ts           Request augmentation for verified user/auth
  utils/
    logger.ts              Pino logger with secret redaction
    users.ts               Public user serializer
    validation.ts          Shared ObjectId, pagination and query helpers
tests/                     Vitest + Supertest tests
```

## Notes

- CORS is restricted to the single exact `FRONTEND_ORIGIN` with credentials
  enabled; other browser origins receive no CORS headers. Production
  (`NODE_ENV=production`) requires `FRONTEND_ORIGIN` and `BETTER_AUTH_URL` to be
  https, and Better Auth trusts `http://localhost:3000`/`:5000` only outside
  production. Vercel previews also run as production, so they never trust
  localhost.
- `TRUST_PROXY` controls the `req.ip` used by IP rate limits and request logs.
  It defaults to one trusted hop in production (Render, Vercel, Cloudflare) and
  to `false` in development. Set it explicitly if your proxy chain has a
  different depth, or to `false` when the API is exposed directly so clients
  cannot spoof `X-Forwarded-For`.
- Sensitive writes are rate limited per authenticated user (pickup request
  creation, payment session creation, upload signing/completion). SSLCommerz
  callbacks are IP-limited and the assistant keeps its own per-user budget.
  Better Auth applies explicit tightened limits to `/api/auth` and stores them
  in MongoDB. Set `RATE_LIMIT_STORE=mongo` so the custom limiter's buckets are
  shared across serverless instances too; the memory default is per instance.
- Helmet sets the standard security headers on API responses. Better Auth
  bodies are capped at 1 MB by `Content-Length`, and chunked bodies are
  refused (411) because they have no trustworthy length.
- SSLCommerz `fail`/`cancel` callbacks are audit-only: they record
  `lastCallbackOutcome`/`lastCallbackReason` but never downgrade a payment. A
  validated `success`/`ipn` callback can reconcile a previously failed attempt
  to PAID, and the unique partial index still allows only one PAID row per
  collection request.
- Anonymous catalogue responses include active records only and omit internal
  fields (Cloudinary public ids, recycling-center contact details and
  capacity); `/api/admin/*` aliases keep the full management projection.
- Request logs are JSON (Pino) with authorization headers, cookies, passwords,
  tokens and the MongoDB URI redacted.
- `SIGINT`/`SIGTERM` stop accepting connections, close MongoDB and exit; a
  10-second timeout forces exit.
- The frontend runs on port 3000 and this API on port 5000.
