export function cookieHeaderFor(account: Record<string, unknown>, assetUrl: URL): string {
  const raw: unknown = account.cookiesJson;
  if (!raw) return '';
  const cookies = JSON.parse(String(raw)) as Array<{
    name?: string;
    value?: string;
    domain?: string;
    expires?: number;
    path?: string;
    partitionKey?: string;
    secure?: boolean;
  }>;
  const now: number = Date.now() / 1000;

  return cookies
    .filter((cookie) => {
      if (cookie.partitionKey != null || !cookie.name || cookie.value == null) return false;
      if (cookie.expires && cookie.expires > 0 && cookie.expires < now) return false;
      const domain: string = (cookie.domain || '').replace(/^\./, '');
      if (!domain || (cookie.secure && assetUrl.protocol !== 'https:')) return false;
      const path = cookie.path || '/';
      if (assetUrl.pathname !== path && !assetUrl.pathname.startsWith(path.endsWith('/') ? path : path + '/'))
        return false;
      return (
        assetUrl.hostname === domain ||
        (cookie.domain?.startsWith('.') && assetUrl.hostname.endsWith(`.${domain}`))
      );
    })
    .sort((a, b) => (b.path || '/').length - (a.path || '/').length)
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
}

export function requiresWeiboCookie(assetUrl: URL): boolean {
  return assetUrl.hostname === 'upload.api.weibo.com' || assetUrl.hostname.endsWith('.weibo.com');
}
