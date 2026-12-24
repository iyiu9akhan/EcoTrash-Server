# dev/scripts

Development-only tooling. Nothing here is part of the production build or
deployment.

## e2e-workflow-seed.mjs

End-to-end demo seed for the local stack. It stops before payment so the
SSLCommerz sandbox checkout can be finished by hand.

```sh
# from EcoTrash-Server, with the local API on :5000 and the Next.js client on :3000
npm run dev:e2e
# or
node --env-file=.env dev/scripts/e2e-workflow-seed.mjs
```

What it does:

- seeds 6 waste categories with exactly 1 inactive (Organic Waste) and
  verifies the inactive row is visible in the Admin Inactive tab but hidden
  from the public catalogue;
- signs in 1 ADMIN, 3 OPERATORS (Downtown, North and South Dhaka) and 6
  CUSTOMERS, all `@ecotrash.local` accounts with the shared password
  `EcoTrash#2026`;
- drives pickup requests through the real HTTP API up to the pre-payment
  stages: REQUESTED, APPROVED, SCHEDULED, COLLECTED, AWAITING_PAYMENT (x2 in two
  service areas), plus one REJECTED and one CANCELLED request;
- never finalizes a request as PAID or COMPLETED and never creates a payment
  record, so the two payable requests are ready for a manual SSLCommerz
  sandbox checkout;
- asserts every step and prints summary tables of categories, operators,
  requests, stage coverage and the exact test credentials.

Safety:

- It only talks to `http://localhost:5000` / `http://localhost:3000` and never
  deploys anything or changes Vercel, CORS, auth or security settings.
- Every record it creates is identifiable (marked requests, `@ecotrash.local`
  accounts). Re-runs clean up only their own previous E2E records first, so the
  script is idempotent.
- Two steps bypass the HTTP API and write to MongoDB directly, mirroring
  `bootstrap:admin`: promoting the test admin profile to ADMIN, and parking one
  demo request at the transient COLLECTED stage (the collect endpoint jumps
  straight to AWAITING_PAYMENT).
- Pre-existing data (users, requests, payments, centres) is never deleted or
  rewritten.

Configuration overrides: `E2E_API_URL`, `E2E_CLIENT_URL`, `E2E_PASSWORD`.

The script intentionally exits with code 1 when any assertion fails, so it can
be used as a smoke test.
