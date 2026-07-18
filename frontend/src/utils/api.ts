const DEFAULT_TIMEOUT_MS = 30_000;

type TimedRequestInit = RequestInit & { timeoutMs?: number };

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
      throw new Error(`${response.status} ${detail}`);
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
