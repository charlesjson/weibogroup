import type { ViewerContext } from '../context.js';

export { parseLimit, parseSafeInt, compactMessages } from '../../utils/helpers.js';

/** Convert a `YYYY-MM-DD` day to the UTC epoch-seconds of its start (00:00:00). */
export function dayStartEpoch(day?: string): number | undefined {
  return day ? Math.floor(new Date(day + 'T00:00:00Z').getTime() / 1000) : undefined;
}

/** Convert a `YYYY-MM-DD` day to the UTC epoch-seconds of its end (23:59:59). */
export function dayEndEpoch(day?: string): number | undefined {
  return day ? Math.floor(new Date(day + 'T23:59:59Z').getTime() / 1000) : undefined;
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
