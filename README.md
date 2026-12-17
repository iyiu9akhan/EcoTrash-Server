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
| `PORT`            | no       | `3000`        | HTTP port (1-65535)                                 |
| `LOG_LEVEL`       | no       | `info`        | Pino level (`fatal` ... `trace`, or `silent`)       |
| `FRONTEND_ORIGIN` | yes      | -             | Allowed CORS origin, e.g. `http://localhost:5173`   |
| `MONGODB_URI`     | yes      | -             | `mongodb://` or `mongodb+srv://` connection string  |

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

## Endpoints

| Method | Path     | Description                                              |
| ------ | -------- | -------------------------------------------------------- |
| GET    | `/health`| Liveness: process is up                                  |
| GET    | `/ready` | Readiness: MongoDB is connected and responds to a ping   |

Readiness returns `503` with a JSON body when the database is unavailable.

## Structure

```
src/
  index.ts                 Bootstrap, HTTP server, graceful shutdown
  app.ts                   Express app factory (CORS, parsing, routes, errors)
  config/env.ts            Typed environment schema and loader
  db/mongoose.ts           Connection lifecycle, status and readiness ping
  errors/app-error.ts      Operational error type
  middleware/
    error-handler.ts       Centralized error handling and 404 handler
    request-logger.ts      HTTP request logging (pino-http)
  routes/health.ts         Health and readiness endpoints
  utils/logger.ts          Pino logger with secret redaction
tests/                     Vitest + Supertest tests
```

## Notes

- CORS is restricted to `FRONTEND_ORIGIN`; other browser origins receive no CORS headers.
- Request logs are JSON (Pino) with authorization headers, cookies, passwords,
  tokens and the MongoDB URI redacted.
- `SIGINT`/`SIGTERM` stop accepting connections, close MongoDB and exit; a
  10-second timeout forces exit.
- No business features are implemented yet.
