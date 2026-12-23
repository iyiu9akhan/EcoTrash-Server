import { describe, expect, it } from 'vitest';
import { isLocalHostname, isLocalMongoUri, isLocalUrl } from '../src/utils/network.js';

describe('local vs remote host detection', () => {
  it('recognizes localhost variants', () => {
    expect(isLocalHostname('localhost')).toBe(true);
    expect(isLocalHostname('127.0.0.1')).toBe(true);
    expect(isLocalHostname('::1')).toBe(true);
    expect(isLocalHostname('ecotrash-server.vercel.app')).toBe(false);
  });

  it('parses MongoDB URIs with credentials, ports and host lists', () => {
    expect(isLocalMongoUri('mongodb://localhost:27017/ecotrash')).toBe(true);
    expect(isLocalMongoUri('mongodb://user:pass@127.0.0.1:27017/ecotrash')).toBe(true);
    expect(
      isLocalMongoUri('mongodb+srv://user:pass@cluster0.example.mongodb.net/ecotrash'),
    ).toBe(false);
    expect(isLocalMongoUri('mongodb://localhost:27017,remote.example:27017/ecotrash')).toBe(
      true,
    );
  });

  it('classifies callback URLs', () => {
    expect(isLocalUrl('http://localhost:5000/api/payments/sslcommerz/ipn')).toBe(true);
    expect(isLocalUrl('https://ecotrash-server.vercel.app/api/payments/sslcommerz/ipn')).toBe(
      false,
    );
    expect(isLocalUrl('not-a-url')).toBe(false);
  });
});
