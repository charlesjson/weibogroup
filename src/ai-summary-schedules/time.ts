export const DEFAULT_DAILY_SUMMARY_TIME = '00:10' satisfies string;

export interface LocalScheduleClock {
  date: string;
  time: string;
}

function partsFor(epochSeconds: number, timeZone: string): Record<string, string> {
  const parts: Intl.DateTimeFormatPart[] = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(epochSeconds * 1000));
  const result: Record<string, string> = {};
  for (const part of parts) if (part.type !== 'literal') result[part.type] = part.value;
  return result;
}

/** Calendar arithmetic over a YYYY-MM-DD civil date, independent of local machine time. */
export function addCalendarDays(date: string, days: number): string {
  const parsed: RegExpExecArray | null = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  if (!parsed || !Number.isSafeInteger(days))
    throw new Error('date must be YYYY-MM-DD and days must be an integer');
  const [, year, month, day]: RegExpExecArray = parsed;
  const instant: Date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day) + days));
  return [
    String(instant.getUTCFullYear()).padStart(4, '0'),
    String(instant.getUTCMonth() + 1).padStart(2, '0'),
    String(instant.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

export function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}

export function isDailyTime(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/u.test(value);
}

export function localScheduleClock(epochSeconds: number, timeZone: string): LocalScheduleClock {
  const parts: Record<string, string> = partsFor(epochSeconds, timeZone);
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/** The first local day a new/edited schedule may run. Equal time means tomorrow. */
export function initialNextRunDate(epochSeconds: number, timeZone: string, scheduledTime: string): string {
  const local: LocalScheduleClock = localScheduleClock(epochSeconds, timeZone);
  return local.time >= scheduledTime ? addCalendarDays(local.date, 1) : local.date;
}
