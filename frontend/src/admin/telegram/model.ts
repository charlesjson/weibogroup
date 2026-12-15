// Entity shapes + pure helpers for the Telegram admin section. Extracted from
// the former 1000-line TelegramConfig.vue so the parsing/formatting rules are
// unit-testable and shared by the split components.
import { translate } from '../../i18n';
import type { AuthCodeRow, ChannelRow, GrantRow, PollerState, TargetRow } from '../../api/notify-types';

export type { GrantOverview } from '../../api/notify';
export type {
  AuthCodeRow,
  ChannelOverviewRow,
  ChannelRow,
  GrantRow,
  ImportPreviewRow,
  IngestSource,
  LogRow,
  MonitorMessageType,
  OverviewTotals,
  PermissionLevel,
  Platform,
  PollerState,
  ProxyType,
  PushJobRow,
  RuleHitRow,
  RuleMatchType,
  RuleRow,
  StatsRow,
  TargetParseItem,
  TargetParseResult,
  TargetRow,
} from '../../api/notify-types';

export type SectionId = 'channels' | 'targets' | 'whitelist' | 'rules' | 'stats';
export type StatsTimeRange = '24h' | '7d' | '30d' | 'all';
export type AuthCodeState = 'active' | 'expired' | 'exhausted';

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

export function formatTargetDisplay(target: Pick<TargetRow, 'displayName' | 'chatId'>): string {
  return target.displayName ? `${target.displayName} (${target.chatId})` : target.chatId;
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

export function parseAlertPreview(alertJson: string): string {
  try {
    const payload = JSON.parse(alertJson) as {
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

export function normalizeBotUsername(raw?: string | null): string {
  return String(raw ?? '')
    .trim()
    .replace(/^@+/, '');
}

export function resolveChannelBotUsername(
  channel: Pick<ChannelRow, 'platform' | 'botUsername'> | null | undefined,
  testBotUsername?: string,
): string {
  if (!channel || channel.platform !== 'telegram') return '';
  return normalizeBotUsername(channel.botUsername) || normalizeBotUsername(testBotUsername);
}

export function buildBindCommand(code: string): string {
  const clean = code.replace(/\s+/g, '');
  return clean ? `/bind ${clean}` : '';
}

export function buildTelegramDeepLink(botUsername: string, code: string): string {
  const cleanBot = normalizeBotUsername(botUsername);
  const cleanCode = code.replace(/\s+/g, '');
  if (!cleanBot || !cleanCode) return '';
  return `https://t.me/${cleanBot}?start=${encodeURIComponent(cleanCode)}`;
}

export function authCodeState(code: AuthCodeRow, nowSec = Math.floor(Date.now() / 1000)): AuthCodeState {
  if (code.maxUses > 0 && code.usedCount >= code.maxUses) return 'exhausted';
  if (code.expiresAt > 0 && code.expiresAt <= nowSec) return 'expired';
  return 'active';
}

export function resolvePollerState(channel: ChannelRow): PollerState {
  if (channel.pollerState) return channel.pollerState;
  if (!channel.enabled) return 'disabled';
  if (channel.pollingStatus) {
    return channel.pollingStatus.sessionStatus === 'active' &&
      channel.pollingStatus.breakerState === 'closed'
      ? 'active'
      : 'degraded';
  }
  return 'unknown';
}

export function isProxyConfigured(channel: ChannelRow): boolean {
  if (channel.proxyConfigured !== undefined) return Boolean(channel.proxyConfigured);
  const pt = (channel.proxyType ?? '').trim().toLowerCase();
  return Boolean(pt && pt !== 'none' && channel.proxyHost?.trim() && (channel.proxyPort ?? 0) > 0);
}

export function formatProxySummary(channel: ChannelRow): string {
  const pt = (channel.proxyType ?? '').trim().toLowerCase();
  const host = (channel.proxyHost ?? '').trim();
  const port = channel.proxyPort ?? 0;
  if (!pt || pt === 'none' || !host) return '';
  return port > 0 ? `${pt}://${host}:${port}` : `${pt}://${host}`;
}

export function parseTimestampSeconds(value: string | number | null | undefined): number | null {
  if (value == null || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  const asNum = Number(value);
  if (Number.isFinite(asNum) && asNum > 0) {
    return asNum > 1e12 ? Math.floor(asNum / 1000) : Math.floor(asNum);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed / 1000);
}

export function renderTemplatePreview(
  template: string,
  sample?: {
    keywords?: string;
    messageType?: string;
    sender?: string;
    group?: string;
    time?: string;
    content?: string;
  },
): string {
  const source = template.trim() || defaultTemplate();
  const values: Record<string, string> = {
    keywords: sample?.keywords || '故障, 超时',
    messageType: sample?.messageType || '红包',
    sender: sample?.sender || '张三',
    group: sample?.group || '产品群',
    time: sample?.time || '2026-12-06 14:30:00',
    content: sample?.content || '核心接口出现超时，请值班同学尽快排查处理。',
  };
  const substituted = source.replace(
    /\{\{\s*(keywords|messageType|sender|group|time|content)\s*\}\}/g,
    (_m, key: string) => {
      return values[key] ?? '';
    },
  );
  return substituted.replace(/<\/?(b|i|u|s|code|pre|strong|em)>/gi, '');
}
