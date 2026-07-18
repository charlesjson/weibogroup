import { fetchJson, fetchVoid } from '../utils/api';

export const API_TOKEN_SCOPES = ['api:read', 'api:write'] as const;
export const API_TOKEN_MAX_EXPIRY_SECONDS = 2_147_483_647;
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
  createdAt: number;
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
