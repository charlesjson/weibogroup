import { translate } from '../i18n';

const DEFAULT_TIMEOUT_MS = 30_000;
export const AUTHENTICATION_REQUIRED_EVENT = 'weibogroup:authentication-required';

export type ApiRequestInit = RequestInit & {
  timeoutMs?: number;
  notifyAuthenticationRequired?: boolean;
};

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

export function localizedError(error: unknown, fallbackKey = 'common.requestFailed'): string {
  if (error instanceof HttpError) {
    return translate('common.requestFailedWithStatus', {
      status: error.status,
    });
  }
  if (error instanceof DOMException && error.name === 'AbortError') return translate('common.requestTimeout');
  return translate(fallbackKey);
}

async function withCheckedResponse<T>(
  url: string,
  options: ApiRequestInit | undefined,
  consume: (response: Response) => T | Promise<T>,
): Promise<T> {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    notifyAuthenticationRequired = true,
    ...fetchOptions
  } = options ?? {};

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, { credentials: 'same-origin', ...fetchOptions, signal: controller.signal });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as Record<string, unknown>;
      const detail = String(body.error || response.statusText);
      const code = typeof body.code === 'string' ? body.code : undefined;
      if (notifyAuthenticationRequired && response.status === 401 && typeof window !== 'undefined') {
        window.dispatchEvent(new Event(AUTHENTICATION_REQUIRED_EVENT));
      }
      throw new HttpError(response.status, code, detail);
    }
    return await consume(response);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJson<T = unknown>(url: string, options?: ApiRequestInit): Promise<T> {
  return withCheckedResponse(url, options, (response) => response.json() as Promise<T>);
}

/** Sends a request whose successful response intentionally has no JSON body. */
export async function fetchVoid(url: string, options?: ApiRequestInit): Promise<void> {
  await withCheckedResponse(url, options, () => undefined);
}
