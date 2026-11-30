export function cookieHeaderFor(account: Record<string, unknown>, assetUrl: URL): string {
  const raw: unknown = account.cookiesJson;
  if (!raw) return '';
  const cookies = JSON.parse(String(raw)) as Array<{
    name?: string;
    value?: string;
    domain?: string;
    expires?: number;
  }>;
  const now: number = Date.now() / 1000;

  return cookies
    .filter((cookie) => {
      if (!cookie.name || cookie.value == null) return false;
      if (cookie.expires && cookie.expires > 0 && cookie.expires < now) return false;
      const domain: string = (cookie.domain || '').replace(/^\./, '');
      return assetUrl.hostname === domain || assetUrl.hostname.endsWith(`.${domain}`);
    })
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
}

export function requiresWeiboCookie(assetUrl: URL): boolean {
  return assetUrl.hostname === 'upload.api.weibo.com' || assetUrl.hostname.endsWith('.weibo.com');
}
