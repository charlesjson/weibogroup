import type { ViewerContext } from '../context.js';

export { parseLimit, parseSafeInt, compactMessages } from '../../utils/helpers.js';

/**
 * Seconds to add to a UTC instant to get the wall-clock time in `timeZone`
 * (i.e. the zone's UTC offset at that instant, DST-aware).
 */
function zoneOffsetSeconds(instantMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(instantMs));
  const at: Record<string, number> = {};
  for (const part of parts) if (part.type !== 'literal') at[part.type] = Number(part.value);
  // 'en-US' renders midnight as hour 24; normalise so Date.UTC stays in-day.
  const hour = at.hour === 24 ? 0 : at.hour;
  const asUtc = Date.UTC(at.year, at.month - 1, at.day, hour, at.minute, at.second);
  return Math.round((asUtc - instantMs) / 1000);
}

/** Resolve `YYYY-MM-DD` to epoch-seconds of the day's start/end wall-clock in `timeZone`. */
function zonedDayEpoch(day: string, endOfDay: boolean, timeZone: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return undefined;
  const [, y, m, d] = match;
  const wallUtc = Date.UTC(Number(y), Number(m) - 1, Number(d), endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0);
  // Convert the wall-clock time to a real instant by removing the zone offset.
  // Re-check the offset at the resolved instant to stay correct across DST steps.
  let epoch = Math.floor(wallUtc / 1000) - zoneOffsetSeconds(wallUtc, timeZone);
  const corrected = Math.floor(wallUtc / 1000) - zoneOffsetSeconds(epoch * 1000, timeZone);
  epoch = corrected;
  return epoch;
}

/** Convert a `YYYY-MM-DD` day to the epoch-seconds of its start (00:00:00) in `timeZone`. */
export function dayStartEpoch(day: string | undefined, timeZone: string): number | undefined {
  return day ? zonedDayEpoch(day, false, timeZone) : undefined;
}

/** Convert a `YYYY-MM-DD` day to the epoch-seconds of its end (23:59:59) in `timeZone`. */
export function dayEndEpoch(day: string | undefined, timeZone: string): number | undefined {
  return day ? zonedDayEpoch(day, true, timeZone) : undefined;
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
