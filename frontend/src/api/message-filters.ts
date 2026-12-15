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

export interface MessageFilterSettings {
  hideAllSystem: boolean;
  hideFansGroup: boolean;
  exemptSpecialFollows: boolean;
  rules: MessageFilterRule[];
  updatedAt: number;
}

export interface UpdateMessageFilterSettingsInput {
  hideAllSystem?: boolean;
  hideFansGroup?: boolean;
  exemptSpecialFollows?: boolean;
  rules?: Array<Omit<MessageFilterRule, 'id'> & { id?: string }>;
}

function normalizeSettingsResponse(settings?: MessageFilterSettings): MessageFilterSettings {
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
  };
}

export async function getMessageFilterSettings(signal?: AbortSignal): Promise<MessageFilterSettings> {
  const response = await fetchJson<{ settings?: MessageFilterSettings }>('/api/admin/message-filters', { signal });
  return normalizeSettingsResponse(response.settings);
}

export async function updateMessageFilterSettings(
  input: UpdateMessageFilterSettingsInput,
): Promise<MessageFilterSettings> {
  const response = await fetchJson<{ settings?: MessageFilterSettings }>('/api/admin/message-filters', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  return normalizeSettingsResponse(response.settings);
}
