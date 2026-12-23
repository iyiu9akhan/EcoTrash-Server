/**
 * Vercel serverless entrypoint.
 *
 * `vercel.json` rewrites every request here, and this re-exports the handler
 * from the compiled Express entrypoint (`src/index.ts` -> `dist/index.js`).
 * The handler builds the app lazily, so no `app.listen` runs on Vercel.
 */
export { default } from '../dist/index.js';
