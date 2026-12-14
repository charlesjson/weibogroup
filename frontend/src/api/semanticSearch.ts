import { fetchJson } from '../utils/api';

export interface SemanticSearchStatus {
  enabled: boolean;
  model: string;
  dimensions: number;
  eligible: number;
  ready: number;
  pending: number;
  failed: number;
  coverage: number;
  lastRunAt: number | null;
  lastIndexedCount: number;
  lastError: string | null;
}

interface SemanticSearchRunResponse {
  indexed: number;
  status: SemanticSearchStatus;
}

interface SemanticSearchReindexResponse {
  reset: number;
  status: SemanticSearchStatus;
}

export async function getSemanticSearchStatus(signal?: AbortSignal): Promise<SemanticSearchStatus> {
  return fetchJson<SemanticSearchStatus>('/api/admin/semantic-search', { signal });
}

export async function runSemanticSearchIndex(): Promise<SemanticSearchRunResponse> {
  return fetchJson<SemanticSearchRunResponse>('/api/admin/semantic-search/run', { method: 'POST' });
}

export async function reindexSemanticSearch(): Promise<SemanticSearchReindexResponse> {
  return fetchJson<SemanticSearchReindexResponse>('/api/admin/semantic-search/reindex', { method: 'POST' });
}
