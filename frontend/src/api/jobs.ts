// Typed client for history-job endpoints (admin log + backfill control).
import { fetchJson } from '../utils/api';
import type { HistoryJob } from '../types';

export interface HistoryJobRow {
  id: number;
  accountId: string;
  accountLabel?: string;
  groupId: string;
  groupName?: string;
  status: string;
  runtimeStatus?: string;
  workerOnline?: boolean;
  jobKind: string;
  requestCount: number;
  intervalSeconds: number;
  durationSeconds: number;
  fetchedCount: number;
  savedCount: number;
  exhausted: boolean;
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  updatedAt?: number;
}

export async function listHistoryJobs(opts: {
  accountId?: string;
  status?: string;
  limit: number;
  offset: number;
}): Promise<{ jobs: HistoryJobRow[]; total: number }> {
  const params = new URLSearchParams({ limit: String(opts.limit), offset: String(opts.offset) });
  if (opts.accountId) params.set('accountId', opts.accountId);
  if (opts.status && opts.status !== 'all') params.set('status', opts.status);
  const data = await fetchJson<{ jobs: HistoryJobRow[]; total: number }>(`/api/admin/history-jobs?${params}`);
  return { jobs: data.jobs ?? [], total: data.total ?? 0 };
}

export async function startBackfill(payload: {
  accountId: string;
  groupId: string;
  count: number;
  intervalSeconds: number;
  durationMinutes: number;
}): Promise<void> {
  await fetchJson('/api/history/jobs/backfill', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function cancelHistoryJob(id: number): Promise<void> {
  await fetchJson(`/api/history/jobs/${id}/cancel`, { method: 'POST' });
}

/** Viewer "load older" path: request one more page of history for a group. */
export async function requestHistoryPage(
  accountId: string,
  groupId: string,
  count: number,
  pages = 1,
): Promise<{ ok?: boolean; job?: HistoryJob }> {
  return fetchJson<{ ok?: boolean; job?: HistoryJob }>('/api/history/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accountId, groupId, count, pages }),
  });
}
