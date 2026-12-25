import { Router } from 'express';
import { getDatabaseStatus, isDatabaseReady } from '../db/mongoose.js';

export const healthRouter = Router();

interface PublicEndpointLink {
  label: string;
  path: string;
}

/** Every existing public GET route (no auth required), canonical mounts only. */
const PUBLIC_ENDPOINTS: readonly PublicEndpointLink[] = [
  { label: 'Waste categories (active)', path: '/api/categories/active' },
  { label: 'Waste categories', path: '/api/categories' },
  { label: 'Service areas (active)', path: '/api/service-areas/active' },
  { label: 'Service areas', path: '/api/service-areas' },
  { label: 'Recycling centers (active)', path: '/api/recycling-centers/active' },
  { label: 'Recycling centers', path: '/api/recycling-centers' },
  { label: 'Health check', path: '/health' },
  { label: 'Readiness check', path: '/ready' },
  { label: 'Auth service check', path: '/api/auth/ok' },
  { label: 'Current session', path: '/api/auth/get-session' },
  { label: 'Public signing keys (JWKS)', path: '/api/auth/jwks' },
];

function endpointLink({ label, path }: PublicEndpointLink): string {
  return `      <a class="endpoint" href="${path}">
        <span class="endpoint-method">GET</span>
        <span class="endpoint-text">
          <span class="endpoint-label">${label}</span>
          <span class="endpoint-path">${path}</span>
        </span>
        <span class="endpoint-arrow" aria-hidden="true">&rarr;</span>
      </a>`;
}

/** Inline-only light status page for GET / (zero external assets). */
export function renderServerStatusPage(): string {
  const links = PUBLIC_ENDPOINTS.map(endpointLink).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>EcoTrash API — Server is running</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    min-height: 100dvh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 40px 16px;
    background: #f8fafc;
    color: #0f172a;
    font-family: ui-sans-system, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  }
  .card {
    width: 100%;
    max-width: 640px;
    padding: 36px;
    background: #ffffff;
    border: 1px solid #e2e8f0;
    border-radius: 20px;
    box-shadow: 0 10px 30px rgba(15, 23, 42, 0.06), 0 2px 8px rgba(15, 23, 42, 0.04);
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding: 6px 12px;
    background: #ecfdf5;
    border: 1px solid #a7f3d0;
    border-radius: 999px;
    font-size: 12.5px;
    font-weight: 600;
    color: #047857;
  }
  .dot {
    position: relative;
    width: 8px;
    height: 8px;
    flex: none;
    border-radius: 999px;
    background: #10b981;
  }
  .dot::after {
    content: "";
    position: absolute;
    inset: -4px;
    border-radius: 999px;
    background: rgba(16, 185, 129, 0.45);
    animation: pulse 2s ease-out infinite;
  }
  @keyframes pulse {
    0% { transform: scale(0.6); opacity: 0.9; }
    70% { transform: scale(1.5); opacity: 0; }
    100% { transform: scale(1.5); opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .dot::after { animation: none; }
  }
  h1 {
    margin: 20px 0 8px;
    font-size: 34px;
    line-height: 1.15;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: #0f172a;
  }
  .subtitle {
    margin: 0;
    font-size: 15px;
    line-height: 1.5;
    color: #64748b;
  }
  .section-title {
    margin: 32px 0 12px;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: #64748b;
  }
  .endpoints {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  .endpoint {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 14px;
    background: #ffffff;
    border: 1px solid #e2e8f0;
    border-radius: 12px;
    text-decoration: none;
    transition: border-color 120ms ease, box-shadow 120ms ease, transform 120ms ease;
  }
  .endpoint:hover, .endpoint:focus-visible {
    border-color: #10b981;
    box-shadow: 0 4px 14px rgba(16, 185, 129, 0.12);
    transform: translateY(-1px);
  }
  .endpoint-method {
    flex: none;
    padding: 3px 7px;
    border-radius: 6px;
    background: #ecfdf5;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.06em;
    color: #059669;
  }
  .endpoint-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
  }
  .endpoint-label {
    font-size: 13px;
    font-weight: 600;
    color: #0f172a;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .endpoint-path {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11.5px;
    color: #64748b;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .endpoint-arrow {
    flex: none;
    font-size: 15px;
    color: #94a3b8;
    transition: color 120ms ease, transform 120ms ease;
  }
  .endpoint:hover .endpoint-arrow, .endpoint:focus-visible .endpoint-arrow {
    color: #059669;
    transform: translateX(2px);
  }
  @media (max-width: 560px) {
    body { padding: 20px 12px; align-items: flex-start; }
    .card { padding: 26px 20px 22px; }
    h1 { font-size: 27px; }
    .endpoints { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
  <main class="card">
    <p class="badge"><span class="dot" aria-hidden="true"></span>Server is running</p>
    <h1>EcoTrash API</h1>
    <p class="subtitle">Backend service is online and ready to handle requests.</p>
    <h2 class="section-title">Public API Endpoints</h2>
    <nav class="endpoints" aria-label="Public API endpoints">
${links}
    </nav>
  </main>
</body>
</html>`;
}

/** Status page at the service root; /api/* routes are untouched. */
healthRouter.get('/', (_req, res) => {
  res.status(200).type('html').send(renderServerStatusPage());
});

/** Liveness: the process is up and serving requests. */
healthRouter.get('/health', (_req, res) => {
  res.status(200).json({
    status: 'ok',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

/** Readiness: dependencies (MongoDB) are usable. */
healthRouter.get('/ready', async (_req, res) => {
  const databaseReady = await isDatabaseReady();
  const databaseState = getDatabaseStatus();

  res.status(databaseReady ? 200 : 503).json({
    status: databaseReady ? 'ready' : 'unavailable',
    timestamp: new Date().toISOString(),
    checks: {
      database: databaseReady ? 'up' : 'down',
      databaseState,
    },
  });
});
