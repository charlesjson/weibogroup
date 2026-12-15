import type { AppLocale } from '../i18n';

/** Transport shapes returned by the notification administration API. */
export type Platform = 'telegram' | 'discord';
export type PermissionLevel = 'owner' | 'admin' | 'viewer';
export type RuleMatchType = 'contains' | 'exact' | 'regex';
export type MonitorMessageType =
  | 'red_envelope'
  | 'image'
  | 'video'
  | 'file'
  | 'audio'
  | 'link'
  | 'weibo_status'
  | 'emoticon'
  | 'text'
  | 'system'
  | 'recall';
export type ProxyType = '' | 'none' | 'http' | 'https' | 'socks5' | 'socks5h';
export type PollerState = 'active' | 'degraded' | 'offline' | 'unknown' | 'disabled';
export type IngestSource =
  | 'realtime'
  | 'latest-poll'
  | 'startup'
  | 'catchup'
  | 'backfill'
  | 'manual-history'
  | 'viewer-sync'
  | 'viewer-older';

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
  locale: AppLocale;
  botUsername?: string | null;
  pollerState?: PollerState;
  lastBeatAt?: string | number | null;
  consecutiveFailures?: number;
  nextRetryAt?: string | number | null;
  lastError?: string | null;
  proxyConfigured?: boolean;
  hasProxyPassword?: boolean;
  proxyType?: string;
  proxyHost?: string;
  proxyPort?: number;
  proxyUsername?: string;
  pollingStatus?: {
    sessionStatus: string;
    breakerState: string;
    lastPollOkAt: number | null;
    counters: unknown;
  } | null;
}

export interface ChannelTestResult {
  ok: boolean;
  botUsername?: string;
  botName?: string;
  reason?: string;
  error?: string;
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

export interface TargetParseItem {
  raw: string;
  chatId: string | null;
  kind?: 'username' | 'numeric' | 'invite' | 'unknown';
  ok?: boolean;
  guildId?: string;
  warning?: string;
}

export interface TargetParseResult {
  targets: string[];
  resolved: TargetParseItem[];
}

export interface TargetTestResult {
  ok: boolean;
  messageId?: string;
  reason?: string;
  error?: string;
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
  destinations: RuleDestinationRow[];
  name: string;
  keywords: string[];
  matchType: string;
  messageTypes?: MonitorMessageType[];
  sourceAccounts: string[];
  sourceGroups: string[];
  sourceSenderUids: string[];
  sourceSenderNames: string[];
  ingestSources: string[];
  enabled: number;
  hitCount: number;
}

interface RuleDestinationRow {
  id: number;
  targetId: number;
  platform: Platform;
  channelConfigId: number;
  targetChat: string;
  targetEnabled: number;
  enabled: number;
  template: string;
  pushStrategy: Record<string, unknown>;
}

export interface RuleHitRow {
  id: number;
  accountId: string;
  groupId: string;
  messageId: string;
  matchedKeyword: string;
  messageTime: number;
  senderUid: string;
  senderName: string;
  createdAt: number;
}

export interface PushJobRow {
  id: number;
  alertEventId?: number;
  platform: Platform;
  channelConfigId: number;
  ruleId?: number | null;
  targetChat: string;
  ruleHitIds?: string;
  alertJson: string;
  template?: string;
  status: string;
  attempts: number;
  nextRetryAt?: number | null;
  lastError?: string | null;
  claimedAt?: number | null;
  sentAt?: number | null;
  createdAt: number;
  updatedAt: number;
  destinationId?: number | null;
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

export interface TargetInput {
  platform: Platform;
  channelConfigId: number;
  chatId: string;
  chatType?: string;
  displayName?: string;
  username?: string;
  source?: string;
  enabled?: boolean;
}

export type TargetPatch = Partial<Omit<TargetInput, 'platform' | 'channelConfigId' | 'chatId'>> & {
  chatId?: string;
};

export interface GrantInput {
  platform: Platform;
  channelConfigId: number;
  chatId: string;
  chatType?: string;
  displayName?: string;
  userId?: string;
  userName?: string;
  level?: PermissionLevel;
  enabled?: boolean;
}

export type GrantPatch = Pick<GrantInput, 'level' | 'enabled' | 'chatType' | 'displayName' | 'userName'>;

export interface AuthCodeInput {
  level: PermissionLevel;
  note: string;
  maxUses: number;
  expiresAt: number;
}

export interface RuleInput {
  platform?: Platform;
  channelConfigId?: number;
  targetId?: number;
  targetIds?: number[];
  destinations?: Array<{
    targetId: number;
    template?: string;
    pushStrategy?: Record<string, unknown>;
    enabled?: boolean;
  }>;
  name?: string;
  keywords?: string[];
  matchType?: RuleMatchType;
  messageTypes?: MonitorMessageType[];
  sourceAccounts?: string[];
  sourceGroups?: string[];
  sourceSenderUids?: string[];
  sourceSenderNames?: string[];
  ingestSources?: IngestSource[];
  template?: string;
  pushStrategy?: Record<string, unknown>;
  enabled?: boolean;
}

export interface RuleImportRow {
  platform?: Platform;
  channelConfigId?: number;
  channelId?: number;
  targetId?: number;
  chatId?: string;
  name?: string;
  keywords?: string | string[];
  matchType?: RuleMatchType;
  messageTypes?: string | string[];
  sourceAccounts?: string | string[];
  sourceGroups?: string | string[];
  sourceSenderUids?: string | string[];
  sourceSenderNames?: string | string[];
  ingestSources?: string | string[];
  template?: string;
  pushStrategy?: Record<string, unknown>;
  enabled?: boolean;
}
