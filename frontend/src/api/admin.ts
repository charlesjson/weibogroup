// Typed client for admin analytics, keyword alerts, and account onboarding.
import { fetchJson } from '../utils/api';

// ── Analytics ────────────────────────────────────────────────────────────────
// Bucket/row shapes vary per view; the view supplies its row type.

export async function statsTimeseries<T>(params: URLSearchParams): Promise<T[]> {
  return (await fetchJson<{ buckets: T[] }>(`/api/admin/stats/timeseries?${params}`)).buckets ?? [];
}

export async function statsKeyword<T>(params: URLSearchParams): Promise<T[]> {
  return (await fetchJson<{ buckets: T[] }>(`/api/admin/stats/keyword?${params}`)).buckets ?? [];
}

export async function statsUsers<T>(params: URLSearchParams): Promise<T[]> {
  return (await fetchJson<{ users: T[] }>(`/api/admin/stats/users?${params}`)).users ?? [];
}

export async function statsWordCloud<T>(params: URLSearchParams): Promise<T[]> {
  return (await fetchJson<{ words: T[] }>(`/api/admin/stats/wordcloud?${params}`)).words ?? [];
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

export async function getOnboardingSession<T>(id: number): Promise<T> {
  return fetchJson<T>(`/api/admin/onboarding/${id}`);
}

export async function submitOnboardingCode(id: number, code: string): Promise<void> {
  await fetchJson(`/api/admin/onboarding/${id}/code`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ code }) });
}

export async function cancelOnboardingSession(id: number): Promise<void> {
  await fetchJson(`/api/admin/onboarding/${id}/cancel`, { method: 'POST' });
}
