import { parseDayRange } from './common.js';

export interface ResolvedQuestionHistoryRange {
  from: string;
  to: string;
}

export type QuestionHistoryRangeResolution =
  | { kind: 'approved'; range: ResolvedQuestionHistoryRange }
  | { kind: 'unsupported' }
  | { kind: 'model-resolved' };

const SEPARATED_DATE_PATTERN: RegExp = /(?:^|[^\d])(\d{4})[-./](\d{1,2})[-./](\d{1,2})(?!\d)/gu;
const CHINESE_DATE_PATTERN: RegExp = /(?:^|[^\d])(\d{4})年(\d{1,2})月(\d{1,2})日?(?!\d)/gu;
const RELATIVE_DAY_PATTERN: RegExp = /前天|昨天|昨日|今天|今日/gu;
const UNSUPPORTED_CHINESE_TIME_PATTERN: RegExp = /最近|近期|近来|上次|那天|前几天|这几天|几天前|几日前|过去(?:几|\d+)?天|此前|之前|此后|以后|之后|以来|上周|本周|这周|上个月|本月|今年|去年/u;
const UNSUPPORTED_ENGLISH_TIME_PATTERN: RegExp = /\b(?:recently|recent|last time|the other day|a few days|several days|before|after|since|last week|this week|last month|this month|last year|this year)\b/iu;

function normalizedDay(year: string, month: string, day: string): string {
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

function isValidDay(day: string, timezone: string): boolean {
  const parsed = parseDayRange(day, day, timezone);
  return parsed.ok && parsed.fromTs !== undefined && parsed.toTs !== undefined;
}

function shiftedCalendarDay(
  referenceDay: string,
  offsetDays: number,
  timezone: string,
): string | undefined {
  const match: RegExpExecArray | null = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(referenceDay);
  if (!match || !isValidDay(referenceDay, timezone)) return undefined;
  const shifted: Date = new Date(Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]) + offsetDays,
  ));
  return shifted.toISOString().slice(0, 10);
}

function collectExplicitDays(
  question: string,
  timezone: string,
  days: Set<string>,
): boolean {
  let invalid: boolean = false;
  for (const pattern of [SEPARATED_DATE_PATTERN, CHINESE_DATE_PATTERN]) {
    for (const match of question.matchAll(pattern)) {
      const [, year, month, day] = match;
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

function hasUnsupportedTimeExpression(question: string): boolean {
  return UNSUPPORTED_CHINESE_TIME_PATTERN.test(question)
    || UNSUPPORTED_ENGLISH_TIME_PATTERN.test(question);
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
    const resolved: string | undefined = shiftedCalendarDay(
      referenceDay,
      offsets[expression]!,
      timezone,
    );
    if (resolved) days.add(resolved);
  }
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
  if (hasUnsupportedTimeExpression(question) || hasInvalidExplicitDay) {
    return { kind: 'unsupported' };
  }
  if (days.size === 0) return { kind: 'model-resolved' };
  const sortedDays: string[] = [...days].sort();
  return {
    kind: 'approved',
    range: { from: sortedDays[0]!, to: sortedDays.at(-1)! },
  };
}
