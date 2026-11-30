// Entity shapes + pure helpers for the Telegram admin section. Extracted from
// the former 1000-line TelegramConfig.vue so the parsing/formatting rules are
// unit-testable and shared by the split components.
import { translate } from '../../i18n';
import type {
  AuthCodeRow,
  ChannelOverviewRow,
  ChannelRow,
  GrantRow,
  ImportPreviewRow,
  LogRow,
  OverviewTotals,
  Platform,
  RuleRow,
  StatsRow,
  TargetRow,
} from '../../api/notify-types';

export type {
  AuthCodeRow,
  ChannelOverviewRow,
  ChannelRow,
  GrantRow,
  ImportPreviewRow,
  LogRow,
  OverviewTotals,
  Platform,
  RuleRow,
  StatsRow,
  TargetRow,
} from '../../api/notify-types';

export type SectionId = 'channels' | 'targets' | 'whitelist' | 'rules' | 'stats';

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
  const sender: string = translate('admin.ui.telegramTemplateSenderSafe');
  const group: string = translate('admin.ui.telegramTemplateGroupSafe');
  const time: string = translate('admin.ui.telegramTemplateTimeSafe');
  return `🔔 <b>{{keywords}}</b>\n\n<b>${sender}:</b> {{sender}}\n<b>${group}:</b> {{group}}\n<b>${time}:</b> {{time}}\n\n{{content}}`;
}

export function splitMultiValue(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function joinMultiValue(values: string[]): string {
  return values
    .map((value) => value.trim())
    .filter(Boolean)
    .join(',');
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const next: string[] = [];
  for (const value of values) {
    const key: string = value.trim();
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
    const match: RegExpMatchArray | null = item.match(/^from\s*[:：]\s*(.+)$/i);
    if (!match) {
      keywords.push(item);
      continue;
    }
    const sender: string = match[1].trim();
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
  const items: string[] = [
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
  const t: string = entry.trim();
  return /^-?\d+$/.test(t) || /^@?[A-Za-z][A-Za-z0-9_]{3,31}$/.test(t);
}

/** Normalize for display/storage: usernames get their `@` back, ids stay as-is. */
export function normalizeAllowlistEntry(entry: string): string {
  const t: string = entry.trim();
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
  const name: string | undefined = grant.displayName?.trim() || fallbackName?.trim();
  if (name) return `${name} (${grant.chatId})`;
  const isGroup: boolean = grant.chatType ? grant.chatType !== 'private' : grant.chatId.startsWith('-');
  const kind: string = translate(
    isGroup ? 'admin.ui.telegram.phase1.grantKindGroup' : 'admin.ui.telegram.phase1.grantKindPrivate',
  );
  return `${kind} ${grant.chatId}`;
}

/** Who the grant applies to: a named user, a bare user id, or the whole chat. */
export function grantScopeLabel(grant: GrantRow): string {
  if (!grant.userId) return translate('admin.ui.telegram.phase1.grantScopeChat');
  const name: string = grant.userName?.trim();
  // Bot /grant stores the id as the name too — treat that as unnamed.
  if (name && name !== grant.userId) return `${name} (${grant.userId})`;
  return translate('admin.ui.telegram.phase1.grantScopeUser', { id: grant.userId });
}

export function summarize(value: string, emptyText: string): string {
  const items: string[] = splitMultiValue(value);
  if (!items.length) return emptyText;
  if (items.length === 1) return items[0];
  return translate('admin.ui.telegram.multipleItems', { first: items[0], count: items.length });
}

export function summarizeConditions(route: RouteEntry): string {
  const items: string[] = splitMultiValue(composeRouteConditions(route));
  if (!items.length) return translate('admin.ui.telegram.globalKeywordsOnly');
  if (items.length === 1) return items[0];
  return translate('admin.ui.telegram.multipleItems', { first: items[0], count: items.length });
}

export function jobSummary(job: JobEntry): string {
  try {
    const payload = JSON.parse(job.alertJson) as {
      senderName?: string;
      groupName?: string;
      content?: string;
    };
    const sender: string = payload.senderName || translate('common.unknownSender');
    const group: string = payload.groupName || translate('admin.ui.telegram.unknownGroup');
    const content: string = String(payload.content || '')
      .replace(/\s+/g, ' ')
      .trim();
    return `${sender} · ${group} · ${content.slice(0, 48) || translate('admin.ui.telegram.emptyMessage')}`;
  } catch {
    return translate('admin.ui.telegram.parseFailed');
  }
}
