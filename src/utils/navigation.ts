import type { Page } from 'playwright';

/**
 * Navigate to `url` with retry + backoff for unreliable connections.
 *
 * When `shouldStop` is provided, each retry iteration checks it BEFORE sleeping —
 * if it returns true, the function throws immediately instead of backoff-waiting.
 * Collector (long-running service) omits it; history-crawler (interactive CLI)
 * passes it so Ctrl+C terminates promptly during the navigation phase.
 */
export async function gotoWithRetry(
  page: Page,
  url: string,
  attempts = 6,
  tag = 'default',
  shouldStop?: () => boolean,
): Promise<void> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      return;
    } catch (error) {
      lastError = error;
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[${tag}] navigation to ${url} failed (attempt ${i + 1}/${attempts}): ${msg}`);
      if (shouldStop?.()) throw lastError instanceof Error ? lastError : new Error(String(lastError));
      await sleep(Math.min(3000 * (i + 1), 20000));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Sleep for `ms` milliseconds. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
