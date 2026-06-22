// Cookie helpers for viewer-side Weibo requests. The collector reuses the live
// browser cookie jar; the viewer instead reconstructs a Cookie header from the
// `cookiesJson` snapshot persisted on the account row.

/** Build a `Cookie` header for `assetUrl` from an account's stored cookie snapshot. */
export function cookieHeaderFor(account: Record<string, unknown>, assetUrl: URL): string {
  const raw = account.cookiesJson;
  if (!raw) return '';
  const cookies = JSON.parse(String(raw)) as Array<{ name?: string; value?: string; domain?: string; expires?: number }>;
  const now = Date.now() / 1000;

  return cookies
    .filter((cookie) => {
      if (!cookie.name || cookie.value == null) return false;
      if (cookie.expires && cookie.expires > 0 && cookie.expires < now) return false;
      const domain = (cookie.domain || '').replace(/^\./, '');
      return assetUrl.hostname === domain || assetUrl.hostname.endsWith(`.${domain}`);
    })
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
}

/** Whether the given host requires authenticated Weibo cookies to fetch. */
export function requiresWeiboCookie(assetUrl: URL): boolean {
  return assetUrl.hostname === 'upload.api.weibo.com' || assetUrl.hostname.endsWith('.weibo.com');
}
