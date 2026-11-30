import type { ViewerContext } from '../context.js';
import { dayEndEpoch, dayStartEpoch } from '../../time.js';
export { parseAccountGroupScope } from '../../utils/account-group-scope.js';
export type { AccountGroupScopeResult } from '../../utils/account-group-scope.js';

export { parseLimit, parseSafeInt, compactMessages } from '../../utils/helpers.js';
export { dayStartEpoch, dayEndEpoch };

export { parseDayRange, type DayRangeResult } from '../../time.js';

export function withActiveFlag(
  context: ViewerContext,
  rows: Array<Record<string, unknown>>,
  nowEpoch: number,
): Array<Record<string, unknown>> {
  const activeWindow: number = Math.max(60, Math.ceil((context.config.pollIntervalMs * 3) / 1000));
  return rows.map((row) => {
    const lastPollAt: number = Number(row.lastPollAt || 0);
    return {
      ...row,
      active: Number(row.tracked) === 1 && lastPollAt > 0 && nowEpoch - lastPollAt <= activeWindow,
    };
  });
}

export function parseTimeBucketPeriod(value: string | undefined): 'daily' | 'weekly' | 'monthly' {
  return value === 'weekly' || value === 'monthly' ? value : 'daily';
}
