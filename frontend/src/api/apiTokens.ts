import { fetchJson, fetchVoid } from '../utils/api';

export const API_TOKEN_SCOPES = ['api:read', 'api:write'] as const;
export const API_TOKEN_MAX_EXPIRY_SECONDS = 2_147_483_647 satisfies number;
export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number];
export type ApiTokenStatus = 'active' | 'expired' | 'revoked';

export interface ApiTokenRecord {
  id: number;
  name: string;
  prefix: string;
  scopes: ApiTokenScope[];
  status: ApiTokenStatus;
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
  requestCount: number;
  errorCount: number;
  errorRate: number;
  averageDurationMs: number | null;
  lastStatusCode: number | null;
  createdAt: number;
}

export interface ApiTokenAuditRecord {
  id: number;
  tokenId: number;
  requestId: string;
  method: string;
  route: string;
  operationId?: string;
  accountId?: string;
  groupId?: string;
  statusCode: number;
  durationMs: number;
  errorCode?: string;
  createdAt: number;
}

export type ApiTokenAuditOutcome = 'all' | 'success' | 'error';

export interface ListApiTokenAuditOptions {
  limit: number;
  offset: number;
  from?: number;
  to?: number;
  outcome?: ApiTokenAuditOutcome;
}

export interface ListApiTokenAuditResponse {
  token: ApiTokenRecord;
  logs: ApiTokenAuditRecord[];
  total: number;
}

interface ListApiTokensResponse {
  tokens: ApiTokenRecord[];
}

export interface CreateApiTokenInput {
  name: string;
  scopes: ApiTokenScope[];
  expiresAt?: number;
}

export interface CreateApiTokenResponse {
  token: string;
  record: ApiTokenRecord;
}

const JSON_HEADERS = { 'content-type': 'application/json' } as const;

export async function listApiTokens(): Promise<ApiTokenRecord[]> {
  const response = await fetchJson<ListApiTokensResponse>('/api/admin/api-tokens');
  return response.tokens;
}

export async function listApiTokenAudit(
  id: number,
  options: ListApiTokenAuditOptions,
): Promise<ListApiTokenAuditResponse> {
  const params: URLSearchParams = new URLSearchParams({
    limit: String(options.limit),
    offset: String(options.offset),
  });
  if (options.outcome && options.outcome !== 'all') params.set('outcome', options.outcome);
  if (options.from !== undefined) params.set('from', String(options.from));
  if (options.to !== undefined) params.set('to', String(options.to));
  return fetchJson<ListApiTokenAuditResponse>(
    `/api/admin/api-tokens/${encodeURIComponent(String(id))}/audit?${params}`,
  );
}

export async function createApiToken(input: CreateApiTokenInput): Promise<CreateApiTokenResponse> {
  return fetchJson<CreateApiTokenResponse>('/api/admin/api-tokens', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(input),
  });
}

export async function revokeApiToken(id: number): Promise<ApiTokenRecord> {
  return fetchJson<ApiTokenRecord>(`/api/admin/api-tokens/${encodeURIComponent(String(id))}/revoke`, {
    method: 'POST',
  });
}

export async function destroyApiToken(id: number): Promise<void> {
  await fetchVoid(`/api/admin/api-tokens/${encodeURIComponent(String(id))}`, { method: 'DELETE' });
}
