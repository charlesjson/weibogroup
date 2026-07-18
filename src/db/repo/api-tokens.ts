import { and, desc, eq, isNull, lt, or, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  parseApiTokenScopes,
  resolveApiTokenStatus,
  type ApiTokenRecord,
  type ApiTokenScope,
} from '../../api-token.js';
import { apiTokens } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';

export interface CreateApiTokenInput {
  name: string;
  tokenHash: string;
  prefix: string;
  scopes: ApiTokenScope[];
  expiresAt?: number;
}

export interface StoredApiToken extends ApiTokenRecord {
  tokenHash: string;
}

type ApiTokenRow = typeof apiTokens.$inferSelect;

function mapStoredToken(row: ApiTokenRow): StoredApiToken {
  const base = {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: parseApiTokenScopes(row.scopes),
    expiresAt: row.expiresAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
  };
  return {
    ...base,
    tokenHash: row.tokenHash,
    status: resolveApiTokenStatus({ expiresAt: base.expiresAt, revokedAt: base.revokedAt }),
  };
}

function publicToken(row: ApiTokenRow): ApiTokenRecord {
  const { tokenHash: _tokenHash, ...record } = mapStoredToken(row);
  return record;
}

export class ApiTokensRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async create(input: CreateApiTokenInput): Promise<ApiTokenRecord> {
    const [row] = await this.db
      .insert(apiTokens)
      .values({
        name: input.name,
        tokenHash: input.tokenHash,
        prefix: input.prefix,
        scopes: input.scopes,
        expiresAt: input.expiresAt ?? null,
        createdAt: nowEpochSql,
      })
      .returning();
    if (!row) throw new Error('API token insert returned no row');
    return publicToken(row);
  }

  async list(): Promise<ApiTokenRecord[]> {
    const rows = await this.db
      .select()
      .from(apiTokens)
      .orderBy(desc(apiTokens.createdAt), desc(apiTokens.id));
    return rows.map(publicToken);
  }

  /** Internal authentication lookup. Callers must never serialize this record. */
  async findByHash(tokenHash: string): Promise<StoredApiToken | undefined> {
    const [row] = await this.db
      .select()
      .from(apiTokens)
      .where(eq(apiTokens.tokenHash, tokenHash))
      .limit(1);
    return row ? mapStoredToken(row) : undefined;
  }

  async touchLastUsed(id: number, at = Math.floor(Date.now() / 1000)): Promise<void> {
    await this.db
      .update(apiTokens)
      .set({ lastUsedAt: at })
      .where(and(
        eq(apiTokens.id, id),
        isNull(apiTokens.revokedAt),
        or(isNull(apiTokens.lastUsedAt), lt(apiTokens.lastUsedAt, at - 60)),
      ));
  }

  async revoke(id: number): Promise<ApiTokenRecord | undefined> {
    const [row] = await this.db
      .update(apiTokens)
      .set({ revokedAt: sql<number>`coalesce(${apiTokens.revokedAt}, extract(epoch from now())::integer)` })
      .where(eq(apiTokens.id, id))
      .returning();
    return row ? publicToken(row) : undefined;
  }

  async destroy(id: number): Promise<boolean> {
    const rows = await this.db
      .delete(apiTokens)
      .where(eq(apiTokens.id, id))
      .returning({ id: apiTokens.id });
    return rows.length > 0;
  }
}
