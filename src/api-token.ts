import { createHash, randomBytes } from 'node:crypto';

export const API_TOKEN_SCOPES = ['api:read', 'api:write'] as const;
export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number];
export type ApiTokenStatus = 'active' | 'expired' | 'revoked';

const API_TOKEN_PREFIX = 'wg_ai_' satisfies string;
const API_TOKEN_RANDOM_BYTES = 32 satisfies number;
const API_TOKEN_VISIBLE_RANDOM_CHARS = 8 satisfies number;
const API_TOKEN_PATTERN: RegExp = /^wg_ai_[A-Za-z0-9_-]{43}$/;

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

export function generateApiToken(): string {
  return API_TOKEN_PREFIX + randomBytes(API_TOKEN_RANDOM_BYTES).toString('base64url');
}

export function isApiToken(value: string): boolean {
  return API_TOKEN_PATTERN.test(value);
}

export function hashApiToken(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function apiTokenPrefix(value: string): string {
  return value.slice(0, API_TOKEN_PREFIX.length + API_TOKEN_VISIBLE_RANDOM_CHARS);
}

export function isApiTokenScope(value: unknown): value is ApiTokenScope {
  return typeof value === 'string' && API_TOKEN_SCOPES.some((scope) => scope === value);
}

/** Treat malformed database scope values as no privileges, never as a wider scope. */
export function parseApiTokenScopes(value: unknown): ApiTokenScope[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(isApiTokenScope))];
}

export function resolveApiTokenStatus(
  token: Pick<ApiTokenRecord, 'expiresAt' | 'revokedAt'>,
  now = Math.floor(Date.now() / 1000),
): ApiTokenStatus {
  if (token.revokedAt !== null) return 'revoked';
  if (token.expiresAt !== null && token.expiresAt <= now) return 'expired';
  return 'active';
}
