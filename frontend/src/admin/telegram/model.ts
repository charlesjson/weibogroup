// Entity shapes + pure helpers for the Telegram admin section. Extracted from
// the former 1000-line TelegramConfig.vue so the parsing/formatting rules are
// unit-testable and shared by the split components.

export interface BotEntry {
  id: number;
  label: string;
  botToken: string;
  chatId: string;
  adminChatIds: string;
  enabled: number;
  proxyType: string;
  proxyHost: string;
  proxyPort: number;
  proxyUsername: string;
  createdAt: number;
  updatedAt: number;
}

export interface RouteEntry {
  id: number;
  botId: number;
  label: string;
  targetChats: string;
  keywords: string;
  messageTemplate: string;
  enabled: number;
  filterAccounts: string;
  filterGroups: string;
  filterSenderUids: string;
  filterSenderNames: string;
  commandManaged: number;
  createdAt: number;
  updatedAt: number;
}

export interface JobEntry {
  id: number;
  routeId: number | null;
  routeLabel: string | null;
  botId: number;
  botLabel: string | null;
  targetChat: string;
  status: string;
  attempts: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  sentAt: number | null;
  alertJson: string;
}

export const DEFAULT_TEMPLATE =
  '🔔 <b>{{keywords}}</b>\n\n<b>发送者：</b>{{sender}}\n<b>群组：</b>{{group}}\n<b>时间：</b>{{time}}\n\n{{content}}';

export function splitMultiValue(value: string): string[] {
  return value.split(/[\n,]/).map((item) => item.trim()).filter(Boolean);
}

export function joinMultiValue(values: string[]): string {
  return values.map((value) => value.trim()).filter(Boolean).join(',');
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const next: string[] = [];
  for (const value of values) {
    const key = value.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    next.push(key);
  }
  return next;
}

/**
 * The 命中条件 textarea mixes keywords with `from:<uid|昵称>` sender filters —
 * one item per line/comma. Numeric senders become uid filters, the rest name
 * filters.
 */
export function parseRouteConditionsInput(value: string): {
  keywords: string[];
  senderUids: string[];
  senderNames: string[];
} {
  const keywords: string[] = [];
  const senderUids: string[] = [];
  const senderNames: string[] = [];

  for (const item of splitMultiValue(value)) {
    const match = item.match(/^from\s*[:：]\s*(.+)$/i);
    if (!match) {
      keywords.push(item);
      continue;
    }
    const sender = match[1].trim();
    if (!sender) continue;
    if (/^\d+$/.test(sender)) senderUids.push(sender);
    else senderNames.push(sender);
  }

  return {
    keywords: dedupe(keywords),
    senderUids: dedupe(senderUids),
    senderNames: dedupe(senderNames),
  };
}

/** Inverse of parseRouteConditionsInput, for populating the edit form. */
export function composeRouteConditions(route: RouteEntry): string {
  const items = [
    ...splitMultiValue(route.keywords),
    ...splitMultiValue(route.filterSenderUids).map((value) => `from:${value}`),
    ...splitMultiValue(route.filterSenderNames).map((value) => `from:${value}`),
  ];
  return items.join('\n');
}

export function formatTime(epoch: number): string {
  const d = new Date(epoch * 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function summarize(value: string, emptyText: string): string {
  const items = splitMultiValue(value);
  if (!items.length) return emptyText;
  if (items.length === 1) return items[0];
  return `${items[0]} 等 ${items.length} 项`;
}

export function summarizeConditions(route: RouteEntry): string {
  const items = splitMultiValue(composeRouteConditions(route));
  if (!items.length) return '仅全局关键词';
  if (items.length === 1) return items[0];
  return `${items[0]} 等 ${items.length} 项`;
}

export function jobSummary(job: JobEntry): string {
  try {
    const payload = JSON.parse(job.alertJson) as { senderName?: string; groupName?: string; content?: string };
    const sender = payload.senderName || '未知发送人';
    const group = payload.groupName || '未知群组';
    const content = String(payload.content || '').replace(/\s+/g, ' ').trim();
    return `${sender} · ${group} · ${content.slice(0, 48) || '空消息'}`;
  } catch {
    return '无法解析告警载荷';
  }
}
