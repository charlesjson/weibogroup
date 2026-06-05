import type { ViewerContext } from '../context.js';

export function parseLimit(rawLimit: unknown, fallback = 1000, max = 5000): number {
  const limit = Number(rawLimit ?? fallback);
  if (!Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(Math.floor(limit), max));
}

export function withActiveFlag(context: ViewerContext, rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const now = Math.floor(Date.now() / 1000);
  const activeWindow = Math.max(60, Math.ceil((context.config.pollIntervalMs * 3) / 1000));
  return rows.map((row) => {
    const lastPollAt = Number(row.lastPollAt || 0);
    return {
      ...row,
      active: Number(row.tracked) === 1 && lastPollAt > 0 && now - lastPollAt <= activeWindow,
    };
  });
}
