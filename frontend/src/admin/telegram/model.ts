// Entity shapes + pure helpers for the Telegram admin section. Extracted from
// the former 1000-line TelegramConfig.vue so the parsing/formatting rules are
// unit-testable and shared by the split components.
import { translate } from '../../i18n';

export type Platform = 'telegram' | 'discord';
export type SectionId = 'channels' | 'targets' | 'whitelist' | 'rules' | 'stats';

export interface ChannelRow {
  id: number;
  platform: Platform;
  label: string;
  botToken: string;
  applicationId?: string;
  enabled: number;
  apiRoot?: string;
  apiBase?: string;
  defaultTarget?: string;
  remarks?: string;
}

export interface TargetRow {
  id: number;
  platform: Platform;
  channelConfigId: number;
  chatId: string;
  chatType: string;
  displayName: string;
  username: string;
  source: string;
  enabled: number;
}

export interface GrantRow {
  id: number;
  platform: Platform;
  channelConfigId: number;
  chatId: string;
  chatType: string;
  displayName: string;
  userId: string;
  userName: string;
  level: string;
  source: string;
  enabled: number;
}

export interface AuthCodeRow {
  id: number;
  code: string;
  level: string;
  note: string;
  maxUses: number;
  usedCount: number;
  expiresAt: number;
}

export interface RuleRow {
  id: number;
  platform: Platform;
  channelConfigId: number;
  targetId: number;
  targetChat: string;
  name: string;
  keywords: string[];
  matchType: string;
  sourceAccounts: string[];
  sourceGroups: string[];
  sourceSenderUids: string[];
  sourceSenderNames: string[];
  ingestSources: string[];
  template: string;
  pushStrategy: Record<string, unknown>;
  enabled: number;
  hitCount: number;
}

export interface OverviewTotals {
  pushCount: number;
  hitCount: number;
  sentCount: number;
  failedCount: number;
  successRate: number;
}

export interface ChannelOverviewRow extends OverviewTotals {
  platform: Platform;
  channelConfigId: number;
  chatCount: number;
  ruleCount: number;
}

export interface StatsRow extends OverviewTotals {
  chatId?: string;
  displayName?: string;
  ruleId?: number;
  ruleName?: string;
  keyword?: string;
  matchType?: string;
}

export interface LogRow {
  id: number;
  kind: string;
  platform: string;
  channelConfigId: number;
  chatId: string;
  userId: string;
  action: string;
  createdAt: number;
}

export interface ImportPreviewRow {
  index: number;
  ok: boolean;
  chatId: string;
  name: string;
  keywords: string[];
  error?: string;
}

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
  apiRoot: string;
  defaultTarget: string;
  remarks: string;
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

export function defaultTemplate(): string {
  const sender = translate('admin.ui.telegramTemplateSenderSafe');
  const group = translate('admin.ui.telegramTemplateGroupSafe');
  const time = translate('admin.ui.telegramTemplateTimeSafe');
  return `🔔 <b>{{keywords}}</b>\n\n<b>${sender}:</b> {{sender}}\n<b>${group}:</b> {{group}}\n<b>${time}:</b> {{time}}\n\n{{content}}`;
}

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

/** Split a stored allowlist string into displayable entries (ids / @usernames). */
export function parseAllowlistEntries(raw: string): string[] {
  return dedupe(String(raw ?? '').split(/[\s,]+/));
}

/**
 * A valid entry is a numeric chat/user id (groups are negative) or a Telegram
 * username — letters/digits/underscores, with or without the leading `@`.
 */
export function isValidAllowlistEntry(entry: string): boolean {
  const t = entry.trim();
  return /^-?\d+$/.test(t) || /^@?[A-Za-z][A-Za-z0-9_]{3,31}$/.test(t);
}

/** Normalize for display/storage: usernames get their `@` back, ids stay as-is. */
export function normalizeAllowlistEntry(entry: string): string {
  const t = entry.trim();
  if (/^-?\d+$/.test(t)) return t;
  return `@${t.replace(/^@/, '')}`;
}

/**
 * Human-readable chat label for a whitelist grant. Bot-paired grants carry a
 * display name; manual ones don't, so a push-target name for the same chat can
 * be passed as fallback. Without any name, type the raw id (群组/私聊 + id) so
 * `-1004326684077` at least reads as a group.
 */
export function grantChatLabel(grant: GrantRow, fallbackName?: string): string {
  const name = grant.displayName?.trim() || fallbackName?.trim();
  if (name) return `${name} (${grant.chatId})`;
  const isGroup = grant.chatType
    ? grant.chatType !== 'private'
    : grant.chatId.startsWith('-');
  const kind = translate(isGroup ? 'admin.ui.telegram.phase1.grantKindGroup' : 'admin.ui.telegram.phase1.grantKindPrivate');
  return `${kind} ${grant.chatId}`;
}

/** Who the grant applies to: a named user, a bare user id, or the whole chat. */
export function grantScopeLabel(grant: GrantRow): string {
  if (!grant.userId) return translate('admin.ui.telegram.phase1.grantScopeChat');
  const name = grant.userName?.trim();
  // Bot /grant stores the id as the name too — treat that as unnamed.
  if (name && name !== grant.userId) return `${name} (${grant.userId})`;
  return translate('admin.ui.telegram.phase1.grantScopeUser', { id: grant.userId });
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
  return translate('admin.ui.telegram.multipleItems', { first: items[0], count: items.length });
}

export function summarizeConditions(route: RouteEntry): string {
  const items = splitMultiValue(composeRouteConditions(route));
  if (!items.length) return translate('admin.ui.telegram.globalKeywordsOnly');
  if (items.length === 1) return items[0];
  return translate('admin.ui.telegram.multipleItems', { first: items[0], count: items.length });
}

export function jobSummary(job: JobEntry): string {
  try {
    const payload = JSON.parse(job.alertJson) as { senderName?: string; groupName?: string; content?: string };
    const sender = payload.senderName || translate('common.unknownSender');
    const group = payload.groupName || translate('admin.ui.telegram.unknownGroup');
    const content = String(payload.content || '').replace(/\s+/g, ' ').trim();
    return `${sender} · ${group} · ${content.slice(0, 48) || translate('admin.ui.telegram.emptyMessage')}`;
  } catch {
    return translate('admin.ui.telegram.parseFailed');
  }
}
