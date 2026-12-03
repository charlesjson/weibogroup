import { INGEST_SOURCES } from './ingest-sources.js';
import type { MatcherRule } from '../db/repo/rules.js';

export interface RuleAlertEventInput {
  id: number;
  accountId: string;
  groupId: string;
  messageId: string;
  source: string;
}

export interface RuleAlertPayloadInput {
  content?: string;
  senderUid?: string;
  senderName?: string;
  messageTime?: number;
  groupName?: string;
}

export interface PreparedRuleMatch {
  ruleId: number;
  matchedKeywords: string[];
  source: 'keyword' | 'sender';
  alert: {
    matchedKeywords: string[];
    senderName: string;
    content: string;
    groupName: string;
    messageTime: number;
  };
}

export interface PushStrategyDecisionInput {
  strategy: Record<string, unknown>;
  nowEpoch: number;
  /** IANA timezone configured for notification wall-clock policies. */
  timeZone?: string;
  lastSentAt?: number;
  sentInCurrentHour?: number;
  /** Minute-of-day override for silent-hours checks; tests inject this so
   * assertions do not depend on the runner's timezone. */
  nowMinuteOfDay?: number;
}

export interface PushStrategyDecision {
  allowed: boolean;
  reason?: 'throttle' | 'silent_hours' | 'max_per_hour';
}

function toArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const items: unknown[] = value;
  return items.map((item) => String(item).trim()).filter(Boolean);
}

function includesNormalized(values: string[], candidate: string | undefined): boolean {
  if (!candidate) return false;
  const normalized: string = candidate.trim().toLowerCase();
  return values.some((value) => value.trim().toLowerCase() === normalized);
}

function exactMatch(content: string, keyword: string): boolean {
  return content.trim().toLowerCase() === keyword.trim().toLowerCase();
}

function containsMatch(content: string, keyword: string): boolean {
  return content.toLowerCase().includes(keyword.toLowerCase());
}

// Compiled patterns, with `null` marking ones that failed to compile so a bad
// rule costs one failed `new RegExp` total instead of one per message. Rules
// churn, so the cache is capped; clearing it is cheap (recompile on demand).
const REGEX_CACHE_MAX = 500 satisfies number;
const regexCache = new Map<string, RegExp | null>();

function regexMatch(content: string, pattern: string): boolean {
  if (pattern.length > 200) return false;
  let re: RegExp | null | undefined = regexCache.get(pattern);
  if (re === undefined) {
    if (regexCache.size >= REGEX_CACHE_MAX) regexCache.clear();
    try {
      re = new RegExp(pattern, 'i');
    } catch {
      re = null;
    }
    regexCache.set(pattern, re);
  }
  return re !== null && re.test(content);
}

export function matchRuleKeywords(content: string, keywords: string[], matchType: string): string[] {
  const matched: string[] = [];
  for (const keyword of keywords) {
    try {
      const ok: boolean =
        matchType === 'exact'
          ? exactMatch(content, keyword)
          : matchType === 'regex'
            ? regexMatch(content, keyword)
            : containsMatch(content, keyword);
      if (ok) matched.push(keyword);
    } catch {
      // Invalid regex patterns are treated as non-matches. Write paths reject
      // oversized regexes; service-level code can disable noisy bad rules later.
    }
  }
  return matched;
}

export function buildRuleMatch(
  rule: MatcherRule,
  event: RuleAlertEventInput,
  payload: RuleAlertPayloadInput,
): PreparedRuleMatch | undefined {
  if (rule.enabled !== 1) return undefined;
  const content: string = String(payload.content || '').trim();
  if (!content) return undefined;

  const ingestSources: string[] = toArray(rule.ingestSources);
  const acceptsSource =
    event.source === 'unknown'
      ? INGEST_SOURCES.every((source) => ingestSources.includes(source))
      : ingestSources.includes(event.source);
  if (!acceptsSource) return undefined;

  const sourceAccounts: string[] = toArray(rule.sourceAccounts);
  if (sourceAccounts.length > 0 && !sourceAccounts.includes(event.accountId)) return undefined;

  const sourceGroups: string[] = toArray(rule.sourceGroups);
  if (sourceGroups.length > 0 && !sourceGroups.includes(event.groupId)) return undefined;

  const senderUidFilters: string[] = toArray(rule.sourceSenderUids);
  const senderNameFilters: string[] = toArray(rule.sourceSenderNames);
  const hasSenderFilters: boolean = senderUidFilters.length > 0 || senderNameFilters.length > 0;
  const senderUid: string = String(payload.senderUid || '').trim();
  const senderMatched: boolean =
    !hasSenderFilters ||
    (senderUid
      ? senderUidFilters.includes(senderUid)
      : includesNormalized(senderNameFilters, payload.senderName));
  if (!senderMatched) return undefined;

  const keywords: string[] = toArray(rule.keywords);
  const matchedKeywords: string[] = matchRuleKeywords(content, keywords, rule.matchType);
  const senderOnlyRule: boolean = hasSenderFilters && keywords.length === 0;
  if (!senderOnlyRule && matchedKeywords.length === 0) return undefined;

  const groupName: string = String(payload.groupName || event.source || '').trim();
  return {
    ruleId: rule.id,
    matchedKeywords,
    source: senderOnlyRule ? 'sender' : 'keyword',
    alert: {
      matchedKeywords,
      senderName: String(payload.senderName || ''),
      content,
      groupName,
      messageTime: payload.messageTime ?? Math.floor(Date.now() / 1000),
    },
  };
}

function parseHourMinute(value: unknown): number | undefined {
  const text: string = String(value ?? '').trim();
  const match: RegExpMatchArray | null = text.match(/^(\d{1,2})(?::(\d{2}))?$/);
  if (!match) return undefined;
  const hour: number = Number(match[1]);
  const minute: number = Number(match[2] || '0');
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return undefined;
  return hour * 60 + minute;
}

function isWithinSilentHours(nowMinute: number, from: number, to: number): boolean {
  if (from === to) return false;
  if (from < to) return nowMinute >= from && nowMinute < to;
  return nowMinute >= from || nowMinute < to;
}

function minuteOfDay(epochSeconds: number, timeZone?: string): number {
  if (!timeZone) {
    const now: Date = new Date(epochSeconds * 1000);
    return now.getHours() * 60 + now.getMinutes();
  }
  const parts: Intl.DateTimeFormatPart[] = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(epochSeconds * 1000));
  let hour: number = 0;
  let minute: number = 0;
  for (const part of parts) {
    if (part.type === 'hour') hour = Number(part.value);
    else if (part.type === 'minute') minute = Number(part.value);
  }
  return hour * 60 + minute;
}

export function evaluatePushStrategy(input: PushStrategyDecisionInput): PushStrategyDecision {
  const throttleSec: number = Number(input.strategy.throttleSec || 0);
  if (throttleSec > 0 && input.lastSentAt && input.nowEpoch - input.lastSentAt < throttleSec) {
    return { allowed: false, reason: 'throttle' };
  }

  const silentFrom: number | undefined = parseHourMinute(input.strategy.silentFrom);
  const silentTo: number | undefined = parseHourMinute(input.strategy.silentTo);
  if (silentFrom !== undefined && silentTo !== undefined) {
    // Admins type "静默开始 23:00" as a configured wall-clock time. The
    // matcher container may run in UTC, so process-local Date fields are not a
    // stable source of that wall clock.
    const nowMinute: number = input.nowMinuteOfDay ?? minuteOfDay(input.nowEpoch, input.timeZone);
    if (isWithinSilentHours(nowMinute, silentFrom, silentTo))
      return { allowed: false, reason: 'silent_hours' };
  }

  const maxPerHour: number = Number(input.strategy.maxPerHour || 0);
  if (maxPerHour > 0 && (input.sentInCurrentHour || 0) >= maxPerHour) {
    return { allowed: false, reason: 'max_per_hour' };
  }
  return { allowed: true };
}
