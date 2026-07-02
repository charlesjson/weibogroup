const DEFAULT_TIMEOUT_MS = 30_000;

export async function fetchJson<T = unknown>(url: string, options?: RequestInit & { timeoutMs?: number }): Promise<T> {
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
    return response.json() as Promise<T>;
  } finally {
    clearTimeout(timer);
  }
}
