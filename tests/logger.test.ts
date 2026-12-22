import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../src/utils/logger.js';

function captureLogs(): { lines: string[]; stream: Writable } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });

  return { lines, stream };
}

describe('createLogger', () => {
  it('redacts credentials from headers, bodies and configuration', () => {
    const { lines, stream } = captureLogs();
    const logger = createLogger('info', stream);

    logger.info(
      {
        req: {
          headers: {
            authorization: 'Bearer super-secret-token',
            cookie: 'session=secret-cookie',
            'x-goog-api-key': 'gemini-secret-key',
          },
        },
        body: {
          password: 'hunter2',
          token: 'secret-body-token',
          apiKey: 'body-api-key',
          storePass: 'ssl-store-pass',
        },
        gateway: { storePasswd: 'ssl-store-passwd' },
        sessionKey: 'gateway-session-key',
        MONGODB_URI: 'mongodb://user:secret@localhost:27017/ecotrash',
        BETTER_AUTH_SECRET: 'better-auth-secret-value',
        SSLCOMMERZ_STORE_PASS: 'ssl-env-pass',
      },
      'request',
    );

    const output = lines.join('');

    expect(output).not.toContain('super-secret-token');
    expect(output).not.toContain('secret-cookie');
    expect(output).not.toContain('hunter2');
    expect(output).not.toContain('secret-body-token');
    expect(output).not.toContain('gemini-secret-key');
    expect(output).not.toContain('body-api-key');
    expect(output).not.toContain('ssl-store-pass');
    expect(output).not.toContain('ssl-store-passwd');
    expect(output).not.toContain('gateway-session-key');
    expect(output).not.toContain('mongodb://user:secret@');
    expect(output).not.toContain('better-auth-secret-value');
    expect(output).not.toContain('ssl-env-pass');
    expect(output).toContain('[REDACTED]');
  });
});
