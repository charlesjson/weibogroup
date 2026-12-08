import { fetchJson } from '../utils/api';
import type { AppLocale } from '../i18n';
import type {
  AuthCodeInput,
  AuthCodeRow,
  ChannelOverviewRow,
  ChannelRow,
  ChannelTestResult,
  GrantInput,
  GrantPatch,
  GrantRow,
  ImportPreviewRow,
  IngestSource,
  LogRow,
  OverviewTotals,
  PermissionLevel,
  Platform,
  PollerState,
  ProxyType,
  PushJobRow,
  RuleHitRow,
  RuleImportRow,
  RuleInput,
  RuleMatchType,
  RuleRow,
  StatsRow,
  TargetInput,
  TargetParseItem,
  TargetParseResult,
  TargetPatch,
  TargetRow,
  TargetTestResult,
} from './notify-types';

export type { PermissionLevel, RuleImportRow, RuleInput } from './notify-types';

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
  proxyType?: string;
  proxyHost?: string;
  proxyPort?: number;
  proxyUsername?: string;
  proxyPassword?: string;
  clearProxyPassword?: boolean;
}

interface ChannelPatch {
  enabled?: boolean;
  label?: string;
  botToken?: string;
  applicationId?: string;
  apiRoot?: string;
  apiBase?: string;
  defaultTarget?: string;
  remarks?: string;
  locale?: AppLocale;
  proxyType?: string;
  proxyHost?: string;
  proxyPort?: number;
  proxyUsername?: string;
  proxyPassword?: string;
  clearProxyPassword?: boolean;
}

interface RuleImportResponse {
  results: ImportPreviewRow[];
}

export interface GrantOverview {
  grant?: GrantRow;
  rules?: RuleRow[];
  pushes?: Array<{ id: number; status: string; targetChat: string; createdAt: number }>;
  logs?: LogRow[];
}

interface NotifyStatsOverview {
  totals: OverviewTotals;
  channels: ChannelOverviewRow[];
  failures: Array<{ id: number; targetChat: string; status: string; lastError: string; updatedAt: number }>;
}

interface StatsRangeOptions {
  from?: number;
  to?: number;
  signal?: AbortSignal;
}

function channelPath(platform: Platform, id: number): string {
  return `/api/admin/channels/${platform}/${id}`;
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return typeof AbortSignal !== 'undefined' && value instanceof AbortSignal;
}

function normalizeStatsOptions(options?: StatsRangeOptions | AbortSignal): StatsRangeOptions {
  if (!options) return {};
  if (isAbortSignal(options)) {
    return { signal: options };
  }
  return options;
}

export async function listChannels(platform: Platform, signal?: AbortSignal): Promise<ChannelRow[]> {
  return (
    (await fetchJson<{ channels: ChannelRow[] }>(`/api/admin/channels?platform=${platform}`, { signal }))
      .channels ?? []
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
  const params = new URLSearchParams({
    platform,
    channelId: String(channelId),
  });
  return (await fetchJson<{ rules: RuleRow[] }>(`/api/admin/rules?${params}`, { signal })).rules ?? [];
}

export async function listRuleHits(
  id: number,
  limit = 30,
  signal?: AbortSignal,
): Promise<RuleHitRow[]> {
  const params = new URLSearchParams({ limit: String(limit) });
  return (
    (await fetchJson<{ hits: RuleHitRow[] }>(`/api/admin/rules/${id}/hits?${params}`, { signal })).hits ?? []
  );
}

export async function listAuthCodes(signal?: AbortSignal): Promise<AuthCodeRow[]> {
  return (await fetchJson<{ codes: AuthCodeRow[] }>('/api/admin/auth-codes', { signal })).codes ?? [];
}

export async function listActivityLogs(
  options: { platform?: Platform; channelId?: number; from?: number; to?: number; limit: number },
  signal?: AbortSignal,
): Promise<LogRow[]> {
  const params = new URLSearchParams({ limit: String(options.limit) });
  if (options.platform) params.set('platform', options.platform);
  if (options.channelId !== undefined && options.channelId > 0) {
    params.set('channelId', String(options.channelId));
  }
  if (options.from !== undefined) params.set('from', String(options.from));
  if (options.to !== undefined) params.set('to', String(options.to));
  return (await fetchJson<{ logs: LogRow[] }>(`/api/admin/activity-logs?${params}`, { signal })).logs ?? [];
}

export async function listPushJobs(
  options: { platform?: Platform; channelId?: number; status?: string; limit?: number },
  signal?: AbortSignal,
): Promise<PushJobRow[]> {
  const params = new URLSearchParams({ limit: String(options.limit ?? 50) });
  if (options.platform) params.set('platform', options.platform);
  if (options.channelId !== undefined && options.channelId > 0) {
    params.set('channelId', String(options.channelId));
  }
  if (options.status) params.set('status', options.status);
  return (await fetchJson<{ jobs: PushJobRow[] }>(`/api/admin/push-jobs?${params}`, { signal })).jobs ?? [];
}

export async function retryPushJob(id: number): Promise<{ ok: boolean; job?: PushJobRow }> {
  return fetchJson<{ ok: boolean; job?: PushJobRow }>(`/api/admin/push-jobs/${id}/retry`, {
    method: 'POST',
  });
}

function statsQueryParams(
  platform: Platform,
  channelId: number,
  opts: StatsRangeOptions,
): URLSearchParams {
  const params = new URLSearchParams({ platform, channelId: String(channelId) });
  if (opts.from !== undefined) params.set('from', String(opts.from));
  if (opts.to !== undefined) params.set('to', String(opts.to));
  return params;
}

export async function getStatsOverview(
  platform: Platform,
  channelId: number,
  options?: StatsRangeOptions | AbortSignal,
): Promise<NotifyStatsOverview> {
  const opts = normalizeStatsOptions(options);
  const params = statsQueryParams(platform, channelId, opts);
  return fetchJson<NotifyStatsOverview>(`/api/admin/stats/overview?${params}`, { signal: opts.signal });
}

export async function getStatsBuckets(
  kind: 'chat' | 'rule' | 'keyword',
  platform: Platform,
  channelId: number,
  options?: StatsRangeOptions | AbortSignal,
): Promise<StatsRow[]> {
  const opts = normalizeStatsOptions(options);
  const params = statsQueryParams(platform, channelId, opts);
  return (
    (
      await fetchJson<{ buckets: StatsRow[] }>(`/api/admin/stats/by-${kind}?${params}`, {
        signal: opts.signal,
      })
    ).buckets ?? []
  );
}

export async function saveChannel(id: number | null, input: ChannelInput): Promise<void> {
  if (id === null) {
    const { clearProxyPassword: _ignored, ...createBody } = input;
    await fetchJson('/api/admin/channels', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(createBody),
    });
    return;
  }
  const { platform, ...patchBody } = input;
  await updateChannel(platform, id, patchBody);
}

export async function updateChannel(platform: Platform, id: number, patch: ChannelPatch): Promise<void> {
  await fetchJson(channelPath(platform, id), {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(patch),
  });
}

export async function deleteChannel(platform: Platform, id: number): Promise<void> {
  await fetchJson(channelPath(platform, id), { method: 'DELETE' });
}

export async function testChannel(platform: Platform, id: number): Promise<ChannelTestResult> {
  return fetchJson<ChannelTestResult>(`${channelPath(platform, id)}/test`, { method: 'POST' });
}

export async function parseTargetsDetail(
  platform: Platform,
  lines: string[],
  signal?: AbortSignal,
): Promise<TargetParseResult> {
  const data = await fetchJson<{
    targets?: string[];
    resolved?: TargetParseItem[];
    previews?: TargetParseItem[];
  }>('/api/admin/targets/parse', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ platform, lines }),
    signal,
  });
  const targets = data.targets ?? [];
  const rawItems = data.resolved ?? data.previews;
  const resolved: TargetParseItem[] =
    rawItems ??
    targets.map((chatId) => ({
      raw: chatId,
      chatId,
      kind: /^-?\d+$/.test(chatId) ? 'numeric' : 'username',
      ok: true,
    }));
  return { targets, resolved };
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

export async function testTarget(id: number, message?: string): Promise<TargetTestResult> {
  const body = message?.trim() ? { message: message.trim() } : {};
  return fetchJson<TargetTestResult>(`/api/admin/targets/${id}/test`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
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

export async function getGrantOverview(id: number, signal?: AbortSignal): Promise<GrantOverview> {
  return fetchJson<GrantOverview>(`/api/admin/whitelist/${id}/overview`, { signal });
}

export async function createAuthCode(
  input: AuthCodeInput,
): Promise<{ id?: number; code: string; level?: string; expiresAt?: number }> {
  return fetchJson<{ id?: number; code: string; level?: string; expiresAt?: number }>(
    '/api/admin/auth-codes',
    {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(input),
    },
  );
}

export async function revokeAuthCode(id: number): Promise<void> {
  await fetchJson(`/api/admin/auth-codes/${id}`, { method: 'DELETE' });
}

export async function saveRule(id: number | null, input: RuleInput): Promise<void> {
  if (id !== null) {
    await updateRule(id, input);
    return;
  }
  await fetchJson('/api/admin/rules', {
    method: 'POST',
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
