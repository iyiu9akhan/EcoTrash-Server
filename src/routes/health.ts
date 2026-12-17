import { Router } from 'express';
import { getDatabaseStatus, isDatabaseReady } from '../db/mongoose.js';

export const healthRouter = Router();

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

  res.status(databaseReady ? 200 : 503).json({
    status: databaseReady ? 'ready' : 'unavailable',
    timestamp: new Date().toISOString(),
    checks: {
      database: databaseReady ? 'up' : 'down',
      databaseState: getDatabaseStatus(),
    },
  });
});
