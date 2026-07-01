import { resolveTargets } from './telegram/targets.js';

export interface TelegramRouteMatchInput {
  id: number;
  botId: number;
  label: string;
  targetChats: string;
  keywords: string;
  messageTemplate: string;
  filterAccounts: string;
  filterGroups: string;
  filterSenderUids: string;
  filterSenderNames: string;
  commandManaged?: number;
}

export interface TelegramAlertEventInput {
  accountId: string;
  groupId: string;
  messageId: string;
  source: string;
}

export interface TelegramAlertPayloadInput {
  content?: string;
  senderUid?: string;
  senderName?: string;
  messageTime?: number;
  groupName?: string;
}

export interface PreparedTelegramRouteMatch {
  routeId: number;
  botId: number;
  routeLabel: string;
  targets: string[];
  keywords: string[];
  alert: {
    matchedKeywords: string[];
    senderName: string;
    content: string;
    groupName: string;
    messageTime: number;
  };
  template?: string;
  source: 'keyword' | 'sender';
}

export function parseDelimitedList(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function matchKeywords(content: string, keywords: Iterable<string>): string[] {
  const lowerContent = content.toLowerCase();
  const matched: string[] = [];
  for (const keyword of keywords) {
    if (lowerContent.includes(keyword.toLowerCase())) matched.push(keyword);
  }
  return matched;
}

function includesNormalized(values: string[], candidate: string | undefined): boolean {
  if (!candidate) return false;
  const normalized = candidate.trim().toLowerCase();
  return values.some((value) => value.trim().toLowerCase() === normalized);
}

export function buildRouteMatch(
  route: TelegramRouteMatchInput,
  event: TelegramAlertEventInput,
  payload: TelegramAlertPayloadInput,
  globalKeywords: Iterable<string>,
): PreparedTelegramRouteMatch | undefined {
  const content = String(payload.content || '').trim();
  if (!content) return undefined;

  const groupName = String(payload.groupName || event.source || '').trim();
  const accountFilters = parseDelimitedList(route.filterAccounts);
  if (accountFilters.length > 0 && !accountFilters.includes(event.accountId)) return undefined;

  const groupFilters = parseDelimitedList(route.filterGroups);
  if (groupFilters.length > 0 && !groupFilters.includes(groupName)) return undefined;

  const senderUidFilters = parseDelimitedList(route.filterSenderUids);
  const senderNameFilters = parseDelimitedList(route.filterSenderNames);
  const hasSenderFilters = senderUidFilters.length > 0 || senderNameFilters.length > 0;
  const senderMatched = (!hasSenderFilters)
    || senderUidFilters.includes(String(payload.senderUid || '').trim())
    || includesNormalized(senderNameFilters, payload.senderName);
  if (!senderMatched) return undefined;

  const routeKeywords = parseDelimitedList(route.keywords);
  const matchedGlobal = matchKeywords(content, globalKeywords);
  const matchedRoute = matchKeywords(content, routeKeywords);
  const matchedKeywords = [...new Set([...matchedGlobal, ...matchedRoute])];
  const senderOnlyRoute = hasSenderFilters && routeKeywords.length === 0;

  if (!senderOnlyRoute && matchedKeywords.length === 0) return undefined;

  // Resolve free-form target lines (t.me links, @names, ids, "label (from t.me/x)")
  // into deliverable chat_ids at job-creation time. Unusable lines are dropped.
  const { targets } = resolveTargets(parseDelimitedList(route.targetChats));
  if (targets.length === 0) return undefined;

  return {
    routeId: route.id,
    botId: route.botId,
    routeLabel: route.label,
    targets,
    keywords: matchedKeywords,
    alert: {
      matchedKeywords,
      senderName: String(payload.senderName || ''),
      content,
      groupName,
      messageTime: payload.messageTime ?? Math.floor(Date.now() / 1000),
    },
    template: route.messageTemplate || undefined,
    source: senderOnlyRoute ? 'sender' : 'keyword',
  };
}
