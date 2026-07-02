import type { RuleWithTarget } from '../db/repo/rules.js';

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
  platform: string;
  channelConfigId: number;
  targetChat: string;
  matchedKeywords: string[];
  source: 'keyword' | 'sender';
  alert: {
    matchedKeywords: string[];
    senderName: string;
    content: string;
    groupName: string;
    messageTime: number;
  };
  template?: string;
}

function toArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item).trim()).filter(Boolean);
}

function includesNormalized(values: string[], candidate: string | undefined): boolean {
  if (!candidate) return false;
  const normalized = candidate.trim().toLowerCase();
  return values.some((value) => value.trim().toLowerCase() === normalized);
}

function exactMatch(content: string, keyword: string): boolean {
  return content.trim().toLowerCase() === keyword.trim().toLowerCase();
}

function containsMatch(content: string, keyword: string): boolean {
  return content.toLowerCase().includes(keyword.toLowerCase());
}

const regexCache = new Map<string, RegExp>();

function regexMatch(content: string, pattern: string): boolean {
  if (pattern.length > 200) return false;
  let re = regexCache.get(pattern);
  if (!re) {
    re = new RegExp(pattern, 'i');
    regexCache.set(pattern, re);
  }
  re.lastIndex = 0;
  return re.test(content);
}

export function matchRuleKeywords(content: string, keywords: string[], matchType: string): string[] {
  const matched: string[] = [];
  for (const keyword of keywords) {
    try {
      const ok = matchType === 'exact'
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
  rule: RuleWithTarget,
  event: RuleAlertEventInput,
  payload: RuleAlertPayloadInput,
): PreparedRuleMatch | undefined {
  if (rule.enabled !== 1 || rule.targetEnabled !== 1) return undefined;
  const content = String(payload.content || '').trim();
  if (!content) return undefined;

  const sourceAccounts = toArray(rule.sourceAccounts);
  if (sourceAccounts.length > 0 && !sourceAccounts.includes(event.accountId)) return undefined;

  const sourceGroups = toArray(rule.sourceGroups);
  if (sourceGroups.length > 0 && !sourceGroups.includes(event.groupId)) return undefined;

  const senderUidFilters = toArray(rule.sourceSenderUids);
  const senderNameFilters = toArray(rule.sourceSenderNames);
  const hasSenderFilters = senderUidFilters.length > 0 || senderNameFilters.length > 0;
  const senderMatched = !hasSenderFilters
    || senderUidFilters.includes(String(payload.senderUid || '').trim())
    || includesNormalized(senderNameFilters, payload.senderName);
  if (!senderMatched) return undefined;

  const keywords = toArray(rule.keywords);
  const matchedKeywords = matchRuleKeywords(content, keywords, rule.matchType);
  const senderOnlyRule = hasSenderFilters && keywords.length === 0;
  if (!senderOnlyRule && matchedKeywords.length === 0) return undefined;

  const groupName = String(payload.groupName || event.source || '').trim();
  return {
    ruleId: rule.id,
    platform: rule.platform,
    channelConfigId: rule.channelConfigId,
    targetChat: rule.targetChat,
    matchedKeywords,
    source: senderOnlyRule ? 'sender' : 'keyword',
    alert: {
      matchedKeywords,
      senderName: String(payload.senderName || ''),
      content,
      groupName,
      messageTime: payload.messageTime ?? Math.floor(Date.now() / 1000),
    },
    template: rule.template || undefined,
  };
}
