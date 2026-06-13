import type { ViewerContext } from '../context.js';

export { parseLimit, parseSafeInt, compactMessages } from '../../utils/helpers.js';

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
