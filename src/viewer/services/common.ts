import type { ViewerContext } from '../context.js';
import { dayEndEpoch, dayStartEpoch } from '../../time.js';
export { parseAccountGroupScope } from '../../utils/account-group-scope.js';
export type { AccountGroupScopeResult } from '../../utils/account-group-scope.js';

export { parseLimit, parseSafeInt, compactMessages } from '../../utils/helpers.js';
export { dayStartEpoch, dayEndEpoch };

export type DayRangeResult =
  | { ok: true; fromTs?: number; toTs?: number }
  | { ok: false; code: 'INVALID_DATE' | 'INVALID_RANGE'; error: string };

/**
 * Resolve optional YYYY-MM-DD boundaries without silently dropping malformed
 * values. Callers can return the structured failure directly from their HTTP
 * seam, keeping every date-filtered route on the same semantics.
 */
export function parseDayRange(
  from: string | undefined,
  to: string | undefined,
  timeZone: string,
): DayRangeResult {
  const fromTs = dayStartEpoch(from, timeZone);
  const toTs = dayEndEpoch(to, timeZone);
  if ((from !== undefined && fromTs === undefined) || (to !== undefined && toTs === undefined)) {
    return { ok: false, code: 'INVALID_DATE', error: 'from and to must be valid calendar dates in YYYY-MM-DD format' };
  }
  if (fromTs !== undefined && toTs !== undefined && fromTs > toTs) {
    return { ok: false, code: 'INVALID_RANGE', error: 'from must be earlier than or equal to to' };
  }
  return { ok: true, fromTs, toTs };
}

export function withActiveFlag(context: ViewerContext, rows: Array<Record<string, unknown>>, nowEpoch: number): Array<Record<string, unknown>> {
  const activeWindow = Math.max(60, Math.ceil((context.config.pollIntervalMs * 3) / 1000));
  return rows.map((row) => {
    const lastPollAt = Number(row.lastPollAt || 0);
    return {
      ...row,
      active: Number(row.tracked) === 1 && lastPollAt > 0 && nowEpoch - lastPollAt <= activeWindow,
    };
  });
}
