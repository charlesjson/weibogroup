const DEFAULT_TIMEZONE = 'Asia/Shanghai';

function partsFor(epochSeconds: number, timeZone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(epochSeconds * 1000));
  const out: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') out[part.type] = part.value;
  }
  return out;
}

export function formatZonedDateTime(epochSeconds: number, timeZone = DEFAULT_TIMEZONE): string {
  const parts = partsFor(epochSeconds, timeZone);
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

/**
 * Seconds to add to a UTC instant to get the wall-clock time in `timeZone`
 * (i.e. the zone's UTC offset at that instant, DST-aware).
 */
export function zoneOffsetSeconds(instantMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instantMs));
  const at: Record<string, number> = {};
  for (const part of parts) if (part.type !== 'literal') at[part.type] = Number(part.value);
  const asUtc = Date.UTC(at.year, at.month - 1, at.day, at.hour, at.minute, at.second);
  return Math.round((asUtc - instantMs) / 1000);
}

/** Resolve `YYYY-MM-DD` to epoch-seconds of the day's start/end wall-clock in `timeZone`. */
function zonedDayEpoch(day: string, endOfDay: boolean, timeZone: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return undefined;
  const [, y, m, d] = match;
  const wallUtc = Date.UTC(Number(y), Number(m) - 1, Number(d), endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0);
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

export function currentDayStartEpoch(timeZone = DEFAULT_TIMEZONE): number {
  const parts = partsFor(Math.floor(Date.now() / 1000), timeZone);
  return dayStartEpoch(`${parts.year}-${parts.month}-${parts.day}`, timeZone)!;
}
