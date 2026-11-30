import { fetchJson } from '../utils/api';
import type { AppLocale } from '../i18n';
import type {
  AuthCodeRow,
  ChannelOverviewRow,
  ChannelRow,
  AuthCodeInput,
  GrantInput,
  GrantPatch,
  IngestSource,
  PermissionLevel,
  GrantRow,
  ImportPreviewRow,
  LogRow,
  OverviewTotals,
  Platform,
  RuleImportRow,
  RuleInput,
  RuleMatchType,
  RuleRow,
  StatsRow,
  TargetRow,
  TargetInput,
  TargetPatch,
} from './notify-types';

export type {
  AuthCodeInput,
  GrantInput,
  GrantPatch,
  IngestSource,
  PermissionLevel,
  RuleImportRow,
  RuleInput,
  RuleMatchType,
  TargetInput,
  TargetPatch,
} from './notify-types';

const JSON_HEADERS = { 'content-type': 'application/json' } as const;

export interface ChannelInput {
  platform: Platform;
  label: string;
  botToken?: string;
  applicationId?: string;
  apiRoot?: string;
  apiBase?: string;
  defaultTarget?: string;
  remarks?: string;
  locale: AppLocale;
}

export interface RuleImportResponse {
  results: ImportPreviewRow[];
}

export interface GrantOverview {
  grant?: GrantRow;
  rules?: RuleRow[];
  pushes?: Array<{ id: number; status: string; targetChat: string; createdAt: number }>;
  logs?: LogRow[];
}

export interface NotifyStatsOverview {
  totals: OverviewTotals;
  channels: ChannelOverviewRow[];
  failures: Array<{ id: number; targetChat: string; status: string; lastError: string; updatedAt: number }>;
}

function channelPath(platform: Platform, id: number): string {
  return `/api/admin/channels/${platform}/${id}`;
}

export async function listChannels(platform: Platform): Promise<ChannelRow[]> {
  return (
    (await fetchJson<{ channels: ChannelRow[] }>(`/api/admin/channels?platform=${platform}`)).channels ?? []
  );
}

export async function listTargets(
  platform: Platform,
  channelId: number,
  signal?: AbortSignal,
): Promise<TargetRow[]> {
  return (
    (
      await fetchJson<{ targets: TargetRow[] }>(
        `/api/admin/targets?platform=${platform}&channelId=${channelId}`,
        { signal },
      )
    ).targets ?? []
  );
}

export async function listAllTargets(platform: Platform, signal?: AbortSignal): Promise<TargetRow[]> {
  return (
    (await fetchJson<{ targets: TargetRow[] }>(`/api/admin/targets?platform=${platform}`, { signal }))
      .targets ?? []
  );
}

export async function listGrants(
  platform: Platform,
  channelId: number,
  signal?: AbortSignal,
): Promise<GrantRow[]> {
  return (
    (
      await fetchJson<{ grants: GrantRow[] }>(
        `/api/admin/whitelist?platform=${platform}&channelId=${channelId}`,
        { signal },
      )
    ).grants ?? []
  );
}

export async function listRules(
  platform: Platform,
  channelId: number,
  signal?: AbortSignal,
): Promise<RuleRow[]> {
  return (
    (
      await fetchJson<{ rules: RuleRow[] }>(`/api/admin/rules?platform=${platform}&channelId=${channelId}`, {
        signal,
      })
    ).rules ?? []
  );
}

export async function listAuthCodes(signal?: AbortSignal): Promise<AuthCodeRow[]> {
  return (await fetchJson<{ codes: AuthCodeRow[] }>('/api/admin/auth-codes', { signal })).codes ?? [];
}

export async function listActivityLogs(
  options: { platform?: Platform; limit: number },
  signal?: AbortSignal,
): Promise<LogRow[]> {
  const params: URLSearchParams = new URLSearchParams({ limit: String(options.limit) });
  if (options.platform) params.set('platform', options.platform);
  return (await fetchJson<{ logs: LogRow[] }>(`/api/admin/activity-logs?${params}`, { signal })).logs ?? [];
}

export async function getStatsOverview(
  platform: Platform,
  channelId: number,
  signal?: AbortSignal,
): Promise<NotifyStatsOverview> {
  return fetchJson<NotifyStatsOverview>(
    `/api/admin/stats/overview?platform=${platform}&channelId=${channelId}`,
    { signal },
  );
}

export async function getStatsBuckets(
  kind: 'chat' | 'rule' | 'keyword',
  platform: Platform,
  channelId: number,
  signal?: AbortSignal,
): Promise<StatsRow[]> {
  return (
    (
      await fetchJson<{ buckets: StatsRow[] }>(
        `/api/admin/stats/by-${kind}?platform=${platform}&channelId=${channelId}`,
        { signal },
      )
    ).buckets ?? []
  );
}

export async function saveChannel(id: number | null, input: ChannelInput): Promise<void> {
  await fetchJson(id === null ? '/api/admin/channels' : channelPath(input.platform, id), {
    method: id === null ? 'POST' : 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(input),
  });
}

export async function updateChannel(
  platform: Platform,
  id: number,
  patch: {
    enabled?: boolean;
    label?: string;
    botToken?: string;
    applicationId?: string;
    apiRoot?: string;
    apiBase?: string;
    defaultTarget?: string;
    remarks?: string;
    locale?: AppLocale;
  },
): Promise<void> {
  await fetchJson(channelPath(platform, id), {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(patch),
  });
}

export async function deleteChannel(platform: Platform, id: number): Promise<void> {
  await fetchJson(channelPath(platform, id), { method: 'DELETE' });
}

export async function testChannel(platform: Platform, id: number): Promise<{ ok: boolean }> {
  return fetchJson<{ ok: boolean }>(`${channelPath(platform, id)}/test`, { method: 'POST' });
}

export async function parseTargets(platform: Platform, lines: string[]): Promise<string[]> {
  return (
    (
      await fetchJson<{ targets: string[] }>('/api/admin/targets/parse', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ platform, lines }),
      })
    ).targets ?? []
  );
}

export async function createTarget(input: TargetInput): Promise<void> {
  await fetchJson('/api/admin/targets', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(input),
  });
}

export async function updateTarget(id: number, patch: TargetPatch): Promise<void> {
  await fetchJson(`/api/admin/targets/${id}`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(patch),
  });
}

export async function deleteTarget(id: number): Promise<void> {
  await fetchJson(`/api/admin/targets/${id}`, { method: 'DELETE' });
}

export async function createGrant(input: GrantInput): Promise<void> {
  await fetchJson('/api/admin/whitelist', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(input),
  });
}

export async function updateGrant(id: number, patch: GrantPatch): Promise<void> {
  await fetchJson(`/api/admin/whitelist/${id}`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(patch),
  });
}

export async function deleteGrant(id: number): Promise<void> {
  await fetchJson(`/api/admin/whitelist/${id}`, { method: 'DELETE' });
}

export async function getGrantOverview(id: number): Promise<GrantOverview> {
  return fetchJson<GrantOverview>(`/api/admin/whitelist/${id}/overview`);
}

export async function createAuthCode(input: AuthCodeInput): Promise<{ code: string }> {
  return fetchJson<{ code: string }>('/api/admin/auth-codes', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(input),
  });
}

export async function revokeAuthCode(id: number): Promise<void> {
  await fetchJson(`/api/admin/auth-codes/${id}`, { method: 'DELETE' });
}

export async function saveRule(id: number | null, input: RuleInput): Promise<void> {
  await fetchJson(id === null ? '/api/admin/rules' : `/api/admin/rules/${id}`, {
    method: id === null ? 'POST' : 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(input),
  });
}

export async function updateRule(id: number, patch: RuleInput): Promise<void> {
  await fetchJson(`/api/admin/rules/${id}`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(patch),
  });
}

export async function deleteRule(id: number): Promise<void> {
  await fetchJson(`/api/admin/rules/${id}`, { method: 'DELETE' });
}

export async function batchRules(action: 'enable' | 'disable' | 'delete', ids: number[]): Promise<void> {
  await fetchJson('/api/admin/rules/batch', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ action, ids }),
  });
}

export async function importRules(rows: RuleImportRow[], apply = false): Promise<RuleImportResponse> {
  return fetchJson<RuleImportResponse>('/api/admin/rules/import', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ rows, ...(apply ? { apply: true } : {}) }),
  });
}
