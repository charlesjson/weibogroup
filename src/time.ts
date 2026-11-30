const DEFAULT_TIMEZONE = 'Asia/Shanghai' satisfies string;

// Cache formatter configuration, never timestamps or UTC offsets (DST changes).
const formatters = new Map<string, Intl.DateTimeFormat>();
const FORMATTER_CACHE_LIMIT = 64 satisfies number;

function dateFormatter(timeZone: string, minute = false): Intl.DateTimeFormat {
  const key: string = `${minute ? 'minute' : 'second'}:${timeZone}`;
  const cached: Intl.DateTimeFormat | undefined = formatters.get(key);
  if (cached) return cached;
  const formatter: Intl.DateTimeFormat = new Intl.DateTimeFormat(minute ? 'zh-CN' : 'en-US', {
    timeZone,
    ...(minute ? {} : { hourCycle: 'h23' as const }),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    ...(minute ? {} : { second: '2-digit' as const }),
  });
  if (formatters.size >= FORMATTER_CACHE_LIMIT) formatters.delete(formatters.keys().next().value!);
  formatters.set(key, formatter);
  return formatter;
}

function partsFor(epochSeconds: number, timeZone: string): Record<string, string> {
  const parts: Intl.DateTimeFormatPart[] = dateFormatter(timeZone).formatToParts(
    new Date(epochSeconds * 1000),
  );
  const out: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') out[part.type] = part.value;
  }
  return out;
}

export function formatZonedDateTime(epochSeconds: number, timeZone = DEFAULT_TIMEZONE): string {
  const parts: Record<string, string> = partsFor(epochSeconds, timeZone);
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

/** Format epoch-seconds as a zh-CN wall-clock value through minutes in `timeZone`. */
export function formatZonedMinute(epochSeconds: number, timeZone: string): string {
  return dateFormatter(timeZone, true).format(new Date(epochSeconds * 1000));
}

/**
 * Seconds to add to a UTC instant to get the wall-clock time in `timeZone`
 * (i.e. the zone's UTC offset at that instant, DST-aware).
 */
export function zoneOffsetSeconds(instantMs: number, timeZone: string): number {
  const parts: Intl.DateTimeFormatPart[] = dateFormatter(timeZone).formatToParts(new Date(instantMs));
  const at: Record<string, number> = {};
  for (const part of parts) if (part.type !== 'literal') at[part.type] = Number(part.value);
  const asUtc: number = Date.UTC(at.year, at.month - 1, at.day, at.hour, at.minute, at.second);
  return Math.round((asUtc - instantMs) / 1000);
}

/** Epoch-seconds of a wall-clock instant in `timeZone` (DST-aware, two-pass). */
function zonedWallClockEpoch(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): number {
  const wallUtc: number = Date.UTC(year, month - 1, day, hour, minute, second);
  const guess: number = Math.floor(wallUtc / 1000) - zoneOffsetSeconds(wallUtc, timeZone);
  return Math.floor(wallUtc / 1000) - zoneOffsetSeconds(guess * 1000, timeZone);
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1) return false;
  const leap: boolean = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth: number[] = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1];
}

/** Resolve `YYYY-MM-DD` to epoch-seconds of the day's start/end wall-clock in `timeZone`. */
function zonedDayEpoch(day: string, endOfDay: boolean, timeZone: string): number | undefined {
  const match: RegExpExecArray | null = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return undefined;
  const [, y, m, d]: RegExpExecArray = match;
  if (!isValidCalendarDate(Number(y), Number(m), Number(d))) return undefined;
  return zonedWallClockEpoch(
    Number(y),
    Number(m),
    Number(d),
    endOfDay ? 23 : 0,
    endOfDay ? 59 : 0,
    endOfDay ? 59 : 0,
    timeZone,
  );
}

const RANGE_BOUNDARY_RE: RegExp = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

/**
 * Resolve a range boundary written as `YYYY-MM-DD`, `YYYY-MM-DD HH:mm[:ss]`,
 * or the `T`-separated equivalent to epoch-seconds in `timeZone`. Omitted
 * trailing fields expand to the widest range — start boundaries fill with
 * their minimum, end boundaries with their maximum — so a bare date keeps the
 * existing 00:00:00/23:59:59 day semantics and an end of `HH:mm` covers the
 * whole minute.
 */
export function rangeBoundaryEpoch(
  input: string | undefined,
  boundary: 'start' | 'end',
  timeZone: string,
): number | undefined {
  if (!input) return undefined;
  const match: RegExpExecArray | null = RANGE_BOUNDARY_RE.exec(input.trim());
  if (!match) return undefined;
  const end: boolean = boundary === 'end';
  const [, y, mo, d, h, mi, s]: RegExpExecArray = match;
  const month: number = Number(mo);
  const day: number = Number(d);
  const hour: number = h == null ? (end ? 23 : 0) : Number(h);
  const minute: number = mi == null ? (end ? 59 : 0) : Number(mi);
  const second: number = s == null ? (end ? 59 : 0) : Number(s);
  if (!isValidCalendarDate(Number(y), month, day)) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  return zonedWallClockEpoch(Number(y), month, day, hour, minute, second, timeZone);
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
  const parts: Record<string, string> = partsFor(Math.floor(Date.now() / 1000), timeZone);
  return dayStartEpoch(`${parts.year}-${parts.month}-${parts.day}`, timeZone)!;
}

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
  const fromTs: number | undefined = dayStartEpoch(from, timeZone);
  const toTs: number | undefined = dayEndEpoch(to, timeZone);
  if ((from !== undefined && fromTs === undefined) || (to !== undefined && toTs === undefined)) {
    return {
      ok: false,
      code: 'INVALID_DATE',
      error: 'from and to must be valid calendar dates in YYYY-MM-DD format',
    };
  }
  if (fromTs !== undefined && toTs !== undefined && fromTs > toTs) {
    return { ok: false, code: 'INVALID_RANGE', error: 'from must be earlier than or equal to to' };
  }
  return { ok: true, fromTs, toTs };
}
