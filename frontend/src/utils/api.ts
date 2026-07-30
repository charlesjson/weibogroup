const DEFAULT_TIMEOUT_MS = 30_000;
export const AUTHENTICATION_REQUIRED_EVENT = 'weibogroup:authentication-required';

type TimedRequestInit = RequestInit & { timeoutMs?: number };

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    detail: string,
  ) {
    super(`${status} ${detail}`);
    this.name = 'HttpError';
  }
}

async function withCheckedResponse<T>(
  url: string,
  options: TimedRequestInit | undefined,
  consume: (response: Response) => T | Promise<T>,
): Promise<T> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, ...fetchOptions } = options ?? {};

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, { credentials: 'same-origin', ...fetchOptions, signal: controller.signal });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as Record<string, unknown>;
      const detail = String(body.error || response.statusText);
      const code = typeof body.code === 'string' ? body.code : undefined;
      if (response.status === 401 && typeof window !== 'undefined') {
        window.dispatchEvent(new Event(AUTHENTICATION_REQUIRED_EVENT));
      }
      throw new HttpError(response.status, code, detail);
    }
    return await consume(response);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJson<T = unknown>(url: string, options?: TimedRequestInit): Promise<T> {
  return withCheckedResponse(url, options, (response) => response.json() as Promise<T>);
}

/** Sends a request whose successful response intentionally has no JSON body. */
export async function fetchVoid(url: string, options?: TimedRequestInit): Promise<void> {
  await withCheckedResponse(url, options, () => undefined);
}
