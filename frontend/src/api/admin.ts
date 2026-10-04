// Typed client for admin analytics, keyword alerts, and account onboarding.
import { fetchBlob, fetchJson, type BlobResponse } from '../utils/api';

// ── Analytics ────────────────────────────────────────────────────────────────
// Bucket/row shapes vary per view; the view supplies its row type.

export async function statsTimeseries<T>(params: URLSearchParams, signal?: AbortSignal): Promise<T[]> {
  return (await fetchJson<{ buckets: T[] }>(`/api/admin/stats/timeseries?${params}`, { signal })).buckets ?? [];
}

export async function statsKeyword<T>(params: URLSearchParams, signal?: AbortSignal): Promise<T[]> {
  return (await fetchJson<{ buckets: T[] }>(`/api/admin/stats/keyword?${params}`, { signal })).buckets ?? [];
}

export async function statsUsers<T>(params: URLSearchParams, signal?: AbortSignal): Promise<T[]> {
  return (await fetchJson<{ users: T[] }>(`/api/admin/stats/users?${params}`, { signal })).users ?? [];
}

export async function statsWordCloud<T>(params: URLSearchParams, signal?: AbortSignal): Promise<T[]> {
  return (await fetchJson<{ words: T[] }>(`/api/admin/stats/wordcloud?${params}`, { signal })).words ?? [];
}

export interface ExportMessagesInput {
  accountId: string;
  groupId: string;
  format: 'csv' | 'xlsx' | 'json';
  locale: string;
  from?: string;
  to?: string;
  keyword?: string;
}

export async function exportMessages(input: ExportMessagesInput): Promise<BlobResponse> {
  const params = new URLSearchParams({
    accountId: input.accountId,
    groupId: input.groupId,
    format: input.format,
    locale: input.locale,
  });
  if (input.from) params.set('from', input.from);
  if (input.to) params.set('to', input.to);
  if (input.keyword?.trim()) params.set('keyword', input.keyword.trim());
  return fetchBlob(`/api/admin/export?${params}`);
}

export interface ExportUserMessagesInput {
  accountId: string;
  groupId: string;
  senderUid: string;
  format: 'pdf' | 'zip';
  locale: string;
  from?: string;
  to?: string;
}

/** Image collection for a full sender export can take minutes. */
const USER_EXPORT_TIMEOUT_MS = 10 * 60 * 1000;

export async function exportUserMessages(input: ExportUserMessagesInput): Promise<BlobResponse> {
  const params = new URLSearchParams({
    accountId: input.accountId,
    groupId: input.groupId,
    senderUid: input.senderUid,
    format: input.format,
    locale: input.locale,
  });
  if (input.from) params.set('from', input.from);
  if (input.to) params.set('to', input.to);
  return fetchBlob(`/api/admin/export/user?${params}`, { timeoutMs: USER_EXPORT_TIMEOUT_MS });
}

export interface ExportJob {
  id: string;
  kind: 'messages' | 'user';
  accountId: string;
  groupId: string;
  format: string;
  status: 'queued' | 'running' | 'ready' | 'failed';
  createdAt: number;
  finishedAt: number | null;
  expiresAt: number | null;
  filename: string | null;
  size: number | null;
  errorCode: string | null;
}

export async function createMessageExportJob(input: ExportMessagesInput): Promise<ExportJob> {
  return (await fetchJson<{ job: ExportJob }>('/api/admin/export/jobs/messages', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  })).job;
}

export async function createUserExportJob(input: ExportUserMessagesInput): Promise<ExportJob> {
  return (await fetchJson<{ job: ExportJob }>('/api/admin/export/jobs/user', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  })).job;
}

export async function listExportJobs(): Promise<ExportJob[]> {
  return (await fetchJson<{ jobs: ExportJob[] }>('/api/admin/export/jobs')).jobs;
}

export async function downloadExportJob(id: string): Promise<BlobResponse> {
  return fetchBlob(`/api/admin/export/jobs/${encodeURIComponent(id)}/download`, { timeoutMs: USER_EXPORT_TIMEOUT_MS });
}

// ── Keyword alerts ───────────────────────────────────────────────────────────

export interface KeywordAlert {
  id: number;
  keyword: string;
  enabled: number;
  createdAt: number;
  updatedAt: number;
  hitCount: number;
}

const JSON_HEADERS = { 'content-type': 'application/json' } as const;

export async function listKeywordAlerts(): Promise<KeywordAlert[]> {
  return (await fetchJson<{ keywords: KeywordAlert[] }>('/api/admin/keyword-alerts')).keywords ?? [];
}

export async function createKeywordAlert(keyword: string): Promise<void> {
  await fetchJson('/api/admin/keyword-alerts', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ keyword }) });
}

export async function updateKeywordAlert(id: number, patch: { enabled?: boolean }): Promise<void> {
  await fetchJson(`/api/admin/keyword-alerts/${encodeURIComponent(id)}`, {
    method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify(patch),
  });
}

export async function deleteKeywordAlert(id: number): Promise<void> {
  await fetchJson(`/api/admin/keyword-alerts/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ── Onboarding (QR / SMS account login) ──────────────────────────────────────

export async function createOnboardingSession<T>(payload: Record<string, unknown>): Promise<T> {
  return fetchJson<T>('/api/admin/onboarding', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(payload) });
}

export async function getOnboardingSession<T>(id: number, signal?: AbortSignal): Promise<T> {
  return fetchJson<T>(`/api/admin/onboarding/${id}`, { signal });
}

export async function submitOnboardingCode(id: number, code: string): Promise<void> {
  await fetchJson(`/api/admin/onboarding/${id}/code`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ code }) });
}

export async function resendOnboardingCode<T>(id: number): Promise<T> {
  return fetchJson<T>(`/api/admin/onboarding/${id}/resend-code`, { method: 'POST' });
}

export async function submitOnboardingVerificationAction<T>(id: number, action: Record<string, unknown>): Promise<T> {
  return fetchJson<T>(`/api/admin/onboarding/${id}/verification-action`, {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(action),
  });
}

export async function cancelOnboardingSession(id: number): Promise<void> {
  await fetchJson(`/api/admin/onboarding/${id}/cancel`, { method: 'POST' });
}
