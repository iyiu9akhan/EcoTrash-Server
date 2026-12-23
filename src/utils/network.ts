const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isLocalHostname(hostname: string): boolean {
  return LOCAL_HOSTNAMES.has(hostname.toLowerCase());
}

export function isLocalUrl(value: string): boolean {
  try {
    return isLocalHostname(new URL(value).hostname);
  } catch {
    return false;
  }
}

/**
 * Extracts the first host from a MongoDB connection string without exposing
 * credentials: `mongodb(+srv)://user:pass@host1:27017,host2/db` -> `host1`.
 */
export function isLocalMongoUri(uri: string): boolean {
  const withoutScheme = uri.replace(/^mongodb(\+srv)?:\/\//i, '');
  const afterCredentials = withoutScheme.includes('@')
    ? withoutScheme.slice(withoutScheme.lastIndexOf('@') + 1)
    : withoutScheme;
  const hostList = (afterCredentials.split('/')[0] ?? '').split('?')[0] ?? '';
  const firstHost = hostList.split(',')[0] ?? '';
  const hostname = firstHost.replace(/:\d+$/, '');

  return isLocalHostname(hostname);
}
