const DEFAULT_CALLBACK = '/' satisfies string;
const LOGIN_PATH = '/login' satisfies string;
const CALLBACK_BASE = 'https://weibogroup.invalid' satisfies string;

/**
 * Accept only a same-origin path. This value crosses a redirect seam, so it
 * must never accept an absolute/protocol-relative URL, backslash or control
 * character that a browser/proxy could reinterpret as another origin.
 */
export function safeAuthenticationCallback(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_CALLBACK;
  const candidate: string = value.trim();
  if (!candidate.startsWith('/') || candidate.startsWith('//')) return DEFAULT_CALLBACK;
  if (candidate.includes('\\') || /[\u0000-\u001f\u007f]/u.test(candidate)) return DEFAULT_CALLBACK;
  let parsed: URL;
  try {
    parsed = new URL(candidate, CALLBACK_BASE);
    if (parsed.origin !== CALLBACK_BASE) return DEFAULT_CALLBACK;
    if (decodeURIComponent(parsed.pathname).includes('\\')) return DEFAULT_CALLBACK;
  } catch {
    return DEFAULT_CALLBACK;
  }
  if (parsed.pathname === LOGIN_PATH || parsed.pathname.startsWith(LOGIN_PATH + '/')) return DEFAULT_CALLBACK;
  return parsed.pathname + parsed.search + parsed.hash;
}

export function loginLocation(callback: unknown): string {
  const safeCallback: string = safeAuthenticationCallback(callback);
  const params: URLSearchParams = new URLSearchParams({ callback: safeCallback });
  return `${LOGIN_PATH}?${params.toString()}`;
}
