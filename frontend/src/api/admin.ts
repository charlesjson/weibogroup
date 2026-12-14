// Typed client for admin analytics, exports, and account onboarding.
import { fetchBlob, fetchJson, type BlobResponse } from '../utils/api';
import type {
  ExportEstimateResponse,
  ExportJob,
  ExportJobParams,
  ExportJobProgress,
  ExportJobStatus,
  ExportProgressStage,
} from './wire';

export type {
  ExportEstimateResponse,
  ExportJob,
  ExportJobParams,
  ExportJobProgress,
  ExportJobStatus,
  ExportProgressStage,
} from './wire';

export interface ExportEstimateInput {
  kind: 'messages' | 'user';
  accountId: string;
  groupId: string;
  from?: string;
  to?: string;
  senderUid?: string;
  keyword?: string;
  limit?: number;
}

const JSON_HEADERS = { 'content-type': 'application/json' } as const;

// ── Analytics ────────────────────────────────────────────────────────────────
// Bucket/row shapes vary per view; the view supplies its row type.

export async function statsTimeseries<T>(params: URLSearchParams, signal?: AbortSignal): Promise<T[]> {
  return (
    (await fetchJson<{ buckets: T[] }>(`/api/admin/stats/timeseries?${params}`, { signal })).buckets ?? []
  );
}

export async function statsKeyword<T>(params: URLSearchParams, signal?: AbortSignal): Promise<T[]> {
  return (await fetchJson<{ buckets: T[] }>(`/api/admin/stats/keyword?${params}`, { signal })).buckets ?? [];
}

export async function statsUsers<T>(params: URLSearchParams, signal?: AbortSignal): Promise<T[]> {
  return (await fetchJson<{ users: T[] }>(`/api/admin/stats/users?${params}`, { signal })).users ?? [];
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

export interface ExportUserMessagesInput {
  accountId: string;
  groupId: string;
  senderUid: string;
  format: 'zip';
  locale: string;
  from?: string;
  to?: string;
}

export async function createMessageExportJob(
  input: ExportMessagesInput,
  signal?: AbortSignal,
): Promise<ExportJob> {
  return (
    await fetchJson<{ job: ExportJob }>('/api/admin/export/jobs/messages', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(input),
      signal,
    })
  ).job;
}

export async function createUserExportJob(
  input: ExportUserMessagesInput,
  signal?: AbortSignal,
): Promise<ExportJob> {
  return (
    await fetchJson<{ job: ExportJob }>('/api/admin/export/jobs/user', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(input),
      signal,
    })
  ).job;
}

export async function estimateExport(
  input: ExportEstimateInput,
  signal?: AbortSignal,
): Promise<ExportEstimateResponse> {
  return fetchJson<ExportEstimateResponse>('/api/admin/export/estimate', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(input),
    signal,
  });
}

export async function listExportJobs(signal?: AbortSignal): Promise<ExportJob[]> {
  return (await fetchJson<{ jobs: ExportJob[] }>('/api/admin/export/jobs', { signal })).jobs;
}

export async function cancelExportJob(id: string, signal?: AbortSignal): Promise<ExportJob> {
  return (
    await fetchJson<{ job: ExportJob }>(`/api/admin/export/jobs/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      signal,
    })
  ).job;
}

export async function retryExportJob(id: string, signal?: AbortSignal): Promise<ExportJob> {
  return (
    await fetchJson<{ job: ExportJob }>(`/api/admin/export/jobs/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
      signal,
    })
  ).job;
}

export async function deleteExportJob(
  id: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; id: string }> {
  return fetchJson<{ ok: boolean; id: string }>(`/api/admin/export/jobs/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

export function exportJobDownloadUrl(id: string): string {
  return `/api/admin/export/jobs/${encodeURIComponent(id)}/download`;
}

export async function downloadExportJob(id: string, signal?: AbortSignal): Promise<BlobResponse> {
  return fetchBlob(exportJobDownloadUrl(id), {
    timeoutMs: 10 * 60 * 1000,
    signal,
  });
}

// ── Onboarding (QR / SMS account login) ──────────────────────────────────────

export async function createOnboardingSession<T>(payload: Record<string, unknown>): Promise<T> {
  return fetchJson<T>('/api/admin/onboarding', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload),
  });
}

export async function getOnboardingSession<T>(id: number, signal?: AbortSignal): Promise<T> {
  return fetchJson<T>(`/api/admin/onboarding/${id}`, { signal });
}

export async function cancelOnboardingSession<T = unknown>(id: number): Promise<T> {
  return fetchJson<T>(`/api/admin/onboarding/${id}/cancel`, { method: 'POST' });
}
