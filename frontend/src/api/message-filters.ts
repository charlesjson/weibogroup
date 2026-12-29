import { fetchJson } from '../utils/api';

export type MessageFilterMatchType = 'keyword' | 'regex' | 'sender_uid' | 'sender_name';

export interface MessageFilterRule {
  id: string;
  enabled: boolean;
  matchType: MessageFilterMatchType;
  pattern: string;
  systemOnly: boolean;
  groupIds?: string[];
  note: string;
}

export interface MessageFilterStats {
  totalBlocked: number;
  hideAllSystemCount: number;
  hideFansGroupCount: number;
  ruleCounts: Record<string, number>;
  computedAt: number;
}

export interface MessageFilterSettings {
  hideAllSystem: boolean;
  hideFansGroup: boolean;
  exemptSpecialFollows: boolean;
  rules: MessageFilterRule[];
  updatedAt: number;
  stats?: MessageFilterStats;
}

export interface MessageFilterSettingsResponse {
  settings?: MessageFilterSettings;
  stats?: MessageFilterStats;
}

export interface UpdateMessageFilterSettingsInput {
  hideAllSystem?: boolean;
  hideFansGroup?: boolean;
  exemptSpecialFollows?: boolean;
  rules?: Array<Omit<MessageFilterRule, 'id'> & { id?: string }>;
}

function toSafeCount(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.floor(num);
}

function normalizeStatsResponse(stats?: MessageFilterStats): MessageFilterStats | undefined {
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return undefined;
  const ruleCounts: Record<string, number> = {};
  if (stats.ruleCounts && typeof stats.ruleCounts === 'object' && !Array.isArray(stats.ruleCounts)) {
    for (const [id, rawCount] of Object.entries(stats.ruleCounts)) {
      if (typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0) {
        ruleCounts[id] = Math.floor(rawCount);
      }
    }
  }
  const computedAt = Number(stats.computedAt ?? 0);
  return {
    totalBlocked: toSafeCount(stats.totalBlocked),
    hideAllSystemCount: toSafeCount(stats.hideAllSystemCount),
    hideFansGroupCount: toSafeCount(stats.hideFansGroupCount),
    ruleCounts,
    computedAt: Number.isFinite(computedAt) && computedAt > 0 ? computedAt : 0,
  };
}

function normalizeSettingsResponse(response: MessageFilterSettingsResponse): MessageFilterSettings {
  const settings = response.settings;
  const stats = normalizeStatsResponse(response.stats ?? settings?.stats);
  return {
    hideAllSystem: Boolean(settings?.hideAllSystem),
    hideFansGroup: Boolean(settings?.hideFansGroup),
    exemptSpecialFollows: Boolean(settings?.exemptSpecialFollows),
    rules: Array.isArray(settings?.rules)
      ? settings.rules.map((r) => ({
          ...r,
          groupIds: Array.isArray(r.groupIds) ? r.groupIds : [],
        }))
      : [],
    updatedAt: Number(settings?.updatedAt ?? 0),
    ...(stats ? { stats } : {}),
  };
}

export async function getMessageFilterSettings(signal?: AbortSignal): Promise<MessageFilterSettings> {
  const response = await fetchJson<MessageFilterSettingsResponse>('/api/admin/message-filters', { signal });
  return normalizeSettingsResponse(response);
}

export async function updateMessageFilterSettings(
  input: UpdateMessageFilterSettingsInput,
): Promise<MessageFilterSettings> {
  const response = await fetchJson<MessageFilterSettingsResponse>('/api/admin/message-filters', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  return normalizeSettingsResponse(response);
}
