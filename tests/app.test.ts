import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';

const FRONTEND_ORIGIN = 'http://localhost:3000';

const app = createApp({
  frontendOrigin: FRONTEND_ORIGIN,
  logger: createLogger('silent'),
});

describe('health endpoints', () => {
  it('returns 200 from the liveness endpoint', async () => {
    const response = await request(app).get('/health');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'ok' });
  });

  it('returns 503 from readiness while the database is disconnected', async () => {
    const response = await request(app).get('/ready');

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      status: 'unavailable',
      checks: { database: 'down', databaseState: 'disconnected' },
    });
  });
});

describe('CORS', () => {
  it('allows the configured frontend origin', async () => {
    const response = await request(app).get('/health').set('Origin', FRONTEND_ORIGIN);

    expect(response.headers['access-control-allow-origin']).toBe(FRONTEND_ORIGIN);
  });

  it('answers preflight requests from the configured origin', async () => {
    const response = await request(app)
      .options('/health')
      .set('Origin', FRONTEND_ORIGIN)
      .set('Access-Control-Request-Method', 'GET');

    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(FRONTEND_ORIGIN);
  });

  it('does not send CORS headers to other origins', async () => {
    const response = await request(app).get('/health').set('Origin', 'http://evil.example');

    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('error handling', () => {
  it('returns a JSON 404 for unknown routes', async () => {
    const response = await request(app).get('/missing');

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
  });

  it('returns a JSON 400 for malformed JSON bodies', async () => {
    const response = await request(app)
      .post('/health')
      .set('Content-Type', 'application/json')
      .send('{ "broken": ');

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: { code: 'BAD_REQUEST' },
    });
  });
});
