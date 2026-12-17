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
          },
        },
        body: {
          password: 'hunter2',
          token: 'secret-body-token',
        },
        MONGODB_URI: 'mongodb://user:secret@localhost:27017/ecotrash',
      },
      'request',
    );

    const output = lines.join('');

    expect(output).not.toContain('super-secret-token');
    expect(output).not.toContain('secret-cookie');
    expect(output).not.toContain('hunter2');
    expect(output).not.toContain('secret-body-token');
    expect(output).not.toContain('mongodb://user:secret@');
    expect(output).toContain('[REDACTED]');
  });
});
