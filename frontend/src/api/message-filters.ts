import { fetchJson } from '../utils/api';

export type MessageFilterMatchType = 'keyword' | 'regex' | 'sender_uid' | 'sender_name';

export interface MessageFilterRule {
  id: string;
  enabled: boolean;
  matchType: MessageFilterMatchType;
  pattern: string;
  systemOnly: boolean;
  note: string;
}

export interface MessageFilterSettings {
  hideAllSystem: boolean;
  hideFansGroup: boolean;
  rules: MessageFilterRule[];
  updatedAt: number;
}

export interface UpdateMessageFilterSettingsInput {
  hideAllSystem?: boolean;
  hideFansGroup?: boolean;
  rules?: Array<Omit<MessageFilterRule, 'id'> & { id?: string }>;
}

export async function getMessageFilterSettings(signal?: AbortSignal): Promise<MessageFilterSettings> {
  const response = await fetchJson<{ settings?: MessageFilterSettings }>('/api/admin/message-filters', { signal });
  return {
    hideAllSystem: Boolean(response.settings?.hideAllSystem),
    hideFansGroup: Boolean(response.settings?.hideFansGroup),
    rules: Array.isArray(response.settings?.rules) ? response.settings.rules : [],
    updatedAt: Number(response.settings?.updatedAt ?? 0),
  };
}

export async function updateMessageFilterSettings(
  input: UpdateMessageFilterSettingsInput,
): Promise<MessageFilterSettings> {
  const response = await fetchJson<{ settings?: MessageFilterSettings }>('/api/admin/message-filters', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  return {
    hideAllSystem: Boolean(response.settings?.hideAllSystem),
    hideFansGroup: Boolean(response.settings?.hideFansGroup),
    rules: Array.isArray(response.settings?.rules) ? response.settings.rules : [],
    updatedAt: Number(response.settings?.updatedAt ?? 0),
  };
}
