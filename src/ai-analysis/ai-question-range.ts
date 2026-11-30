import { parseDayRange } from '../time.js';

export interface ResolvedQuestionHistoryRange {
  from: string;
  to: string;
}

export type QuestionHistoryRangeResolution =
  | { kind: 'approved'; range: ResolvedQuestionHistoryRange }
  | { kind: 'group-archive' }
  | { kind: 'unsupported' }
  | { kind: 'model-resolved' };

const SEPARATED_DATE_PATTERN: RegExp = /(?:^|[^\d])(\d{4})[-./](\d{1,2})[-./](\d{1,2})(?!\d)/gu;
const CHINESE_DATE_PATTERN: RegExp = /(?:^|[^\d])(\d{4})年(\d{1,2})月(\d{1,2})日?(?!\d)/gu;
const RELATIVE_DAY_PATTERN: RegExp = /前天|昨天|昨日|今天|今日/gu;
const QUALIFIED_RELATIVE_DAY_WINDOW_PATTERN: RegExp =
  /(?:近|最近|过去|这|本)\s*([0-9]{1,2}|[一二两三四五六七八九十]{1,3})\s*(?:天|日)(内|前)?/gu;
const SUFFIXED_RELATIVE_DAY_WINDOW_PATTERN: RegExp =
  /([0-9]{1,2}|[一二两三四五六七八九十]{1,3})\s*(?:天|日)(内|前)/gu;
const AMBIGUOUS_RELATIVE_DATE_PATTERN: RegExp =
  /上周|本周|上个月|本月|今年|上次|那天|最近几天|最近一段时间|前几天|\blast\s+(?:week|month|year)\b/iu;
const GROUP_SCOPE_PATTERN: RegExp = /群里(?:面)?|群内|群聊(?:里|中|内)|这个群|本群|当前群/u;
const GROUP_ANALYSIS_PATTERN: RegExp =
  /分析|总结|归纳|梳理|整理|汇总|回顾|搜索|搜一下|查找|查一下|找找|看看/u;
const CHINESE_NUMERAL_VALUE: Readonly<Record<string, number>> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

const MAX_RELATIVE_WINDOW_DAYS: number = 31;

function chineseNumeralToNumber(raw: string): number | undefined {
  const normalized: string = raw.replace(/^十/u, '一十');
  const match: RegExpExecArray | null = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/u.exec(
    normalized,
  );
  if (match) {
    const tens: number = match[1] ? CHINESE_NUMERAL_VALUE[match[1]]! : 1;
    const ones: number = match[2] ? CHINESE_NUMERAL_VALUE[match[2]]! : 0;
    const value: number = tens * 10 + ones;
    return value >= 1 && value <= MAX_RELATIVE_WINDOW_DAYS ? value : undefined;
  }
  const value: number = CHINESE_NUMERAL_VALUE[raw] ?? NaN;
  return Number.isInteger(value) && value >= 1 && value <= MAX_RELATIVE_WINDOW_DAYS ? value : undefined;
}

function normalizedDay(year: string, month: string, day: string): string {
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

function isValidDay(day: string, timezone: string): boolean {
  const parsed: ReturnType<typeof parseDayRange> = parseDayRange(day, day, timezone);
  return parsed.ok && parsed.fromTs !== undefined && parsed.toTs !== undefined;
}

function shiftedCalendarDay(referenceDay: string, offsetDays: number, timezone: string): string | undefined {
  const match: RegExpExecArray | null = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(referenceDay);
  if (!match || !isValidDay(referenceDay, timezone)) return undefined;
  const shifted: Date = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + offsetDays),
  );
  return shifted.toISOString().slice(0, 10);
}

function collectExplicitDays(question: string, timezone: string, days: Set<string>): boolean {
  let invalid: boolean = false;
  for (const pattern of [SEPARATED_DATE_PATTERN, CHINESE_DATE_PATTERN]) {
    for (const match of question.matchAll(pattern)) {
      const [, year, month, day]: RegExpExecArray = match;
      if (!year || !month || !day) {
        invalid = true;
        continue;
      }
      const normalized: string = normalizedDay(year, month, day);
      if (isValidDay(normalized, timezone)) {
        days.add(normalized);
      } else {
        invalid = true;
      }
    }
  }
  return invalid;
}

function collectRelativeDays(
  question: string,
  referenceDay: string,
  timezone: string,
  days: Set<string>,
): void {
  const offsets: Readonly<Record<string, number>> = {
    前天: -2,
    昨天: -1,
    昨日: -1,
    今天: 0,
    今日: 0,
  };
  for (const match of question.matchAll(RELATIVE_DAY_PATTERN)) {
    const expression: string = match[0];
    if (expression === '前天' && match.index > 0 && question[match.index - 1] === '大') continue;
    const resolved: string | undefined = shiftedCalendarDay(referenceDay, offsets[expression]!, timezone);
    if (resolved) days.add(resolved);
  }
}

function applyRelativeDayWindowPattern(
  question: string,
  referenceDay: string,
  timezone: string,
  days: Set<string>,
  pattern: RegExp,
): boolean {
  let unresolved: boolean = false;
  for (const match of question.matchAll(pattern)) {
    const rawCount: string = match[1]!;
    const count: number | undefined = /^\d{1,2}$/u.test(rawCount)
      ? Number(rawCount)
      : chineseNumeralToNumber(rawCount);
    if (count === undefined || count < 1 || count > MAX_RELATIVE_WINDOW_DAYS) {
      unresolved = true;
      continue;
    }
    if (match[2] === '前') {
      const resolved: string | undefined = shiftedCalendarDay(referenceDay, -count, timezone);
      if (resolved) days.add(resolved);
      continue;
    }
    const windowStart: string | undefined = shiftedCalendarDay(referenceDay, -(count - 1), timezone);
    if (windowStart) {
      days.add(windowStart);
      days.add(referenceDay);
    }
  }
  return unresolved;
}

function collectRelativeDayWindows(
  question: string,
  referenceDay: string,
  timezone: string,
  days: Set<string>,
): boolean {
  const qualifiedUnresolved: boolean = applyRelativeDayWindowPattern(
    question,
    referenceDay,
    timezone,
    days,
    QUALIFIED_RELATIVE_DAY_WINDOW_PATTERN,
  );
  const suffixedUnresolved: boolean = applyRelativeDayWindowPattern(
    question,
    referenceDay,
    timezone,
    days,
    SUFFIXED_RELATIVE_DAY_WINDOW_PATTERN,
  );
  return qualifiedUnresolved || suffixedUnresolved;
}

/** Resolve question dates or choose the fail-closed/model-resolved search policy. */
export function resolveQuestionHistoryRange(
  question: string | undefined,
  referenceDay: string,
  timezone: string,
): QuestionHistoryRangeResolution {
  if (!question) return { kind: 'model-resolved' };
  const days: Set<string> = new Set<string>();
  const hasInvalidExplicitDay: boolean = collectExplicitDays(question, timezone, days);
  collectRelativeDays(question, referenceDay, timezone, days);
  const hasUnresolvedRelativeWindow: boolean = collectRelativeDayWindows(
    question,
    referenceDay,
    timezone,
    days,
  );
  if (hasInvalidExplicitDay) {
    return { kind: 'unsupported' };
  }
  if (hasUnresolvedRelativeWindow || AMBIGUOUS_RELATIVE_DATE_PATTERN.test(question)) {
    return { kind: 'model-resolved' };
  }
  if (days.size === 0) {
    return GROUP_SCOPE_PATTERN.test(question) && GROUP_ANALYSIS_PATTERN.test(question)
      ? { kind: 'group-archive' }
      : { kind: 'model-resolved' };
  }
  const sortedDays: string[] = [...days].sort();
  return {
    kind: 'approved',
    range: { from: sortedDays[0]!, to: sortedDays.at(-1)! },
  };
}
