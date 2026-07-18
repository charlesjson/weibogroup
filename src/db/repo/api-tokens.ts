import { and, desc, eq, gte, lt, lte, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  parseApiTokenScopes,
  resolveApiTokenStatus,
  type ApiTokenRecord,
  type ApiTokenScope,
} from '../../api-token.js';
import { apiTokenAuditLogs, apiTokens } from '../schema.js';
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

export interface ApiTokenAuditInput {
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
}

export interface ApiTokenAuditRecord extends ApiTokenAuditInput {
  id: number;
  createdAt: number;
}

function mapStoredToken(row: ApiTokenRow): StoredApiToken {
  const requestCount = row.requestCount;
  const errorCount = row.errorCount;
  const totalDurationMs = row.totalDurationMs;
  const base = {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: parseApiTokenScopes(row.scopes),
    expiresAt: row.expiresAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
    requestCount,
    errorCount,
    errorRate: requestCount > 0 ? errorCount / requestCount : 0,
    averageDurationMs: requestCount > 0 ? Math.round((totalDurationMs / requestCount) * 100) / 100 : null,
    lastStatusCode: row.lastStatusCode,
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

  async get(id: number): Promise<ApiTokenRecord | undefined> {
    const [row] = await this.db.select().from(apiTokens).where(eq(apiTokens.id, id)).limit(1);
    return row ? publicToken(row) : undefined;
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

  /** Persist one completed API call and update the token's cheap summary counters atomically. */
  async recordRequest(input: ApiTokenAuditInput): Promise<void> {
    const durationMs = Number.isFinite(input.durationMs)
      ? Math.max(0, Math.min(Math.round(input.durationMs), 2_147_483_647))
      : 0;
    const statusCode = Number.isInteger(input.statusCode) && input.statusCode >= 100 && input.statusCode <= 599
      ? input.statusCode
      : 500;
    await this.db.transaction(async (tx) => {
      await tx.insert(apiTokenAuditLogs).values({
        tokenId: input.tokenId,
        requestId: input.requestId,
        method: input.method,
        route: input.route,
        operationId: input.operationId ?? null,
        accountId: input.accountId ?? null,
        groupId: input.groupId ?? null,
        statusCode,
        durationMs,
        errorCode: input.errorCode ?? null,
        createdAt: nowEpochSql,
      });
      await tx
        .update(apiTokens)
        .set({
          requestCount: sql`${apiTokens.requestCount} + 1`,
          errorCount: sql`${apiTokens.errorCount} + ${statusCode >= 400 ? 1 : 0}`,
          totalDurationMs: sql`${apiTokens.totalDurationMs} + ${durationMs}`,
          lastStatusCode: statusCode,
          lastUsedAt: nowEpochSql,
        })
        .where(eq(apiTokens.id, input.tokenId));
    });
  }

  async listAuditLogs(tokenId: number, options: {
    limit?: number;
    offset?: number;
    from?: number;
    to?: number;
    outcome?: 'all' | 'success' | 'error';
  } = {}): Promise<{ logs: ApiTokenAuditRecord[]; total: number }> {
    const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 50), 200));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const conditions: SQL[] = [eq(apiTokenAuditLogs.tokenId, tokenId)];
    if (options.from !== undefined) conditions.push(gte(apiTokenAuditLogs.createdAt, options.from));
    if (options.to !== undefined) conditions.push(lte(apiTokenAuditLogs.createdAt, options.to));
    if (options.outcome === 'success') conditions.push(lt(apiTokenAuditLogs.statusCode, 400));
    if (options.outcome === 'error') conditions.push(gte(apiTokenAuditLogs.statusCode, 400));
    const where = and(...conditions);
    const [countRows, rows] = await Promise.all([
      this.db.select({ count: sql<number>`count(*)::int` }).from(apiTokenAuditLogs).where(where),
      this.db
        .select()
        .from(apiTokenAuditLogs)
        .where(where)
        .orderBy(desc(apiTokenAuditLogs.createdAt), desc(apiTokenAuditLogs.id))
        .limit(limit)
        .offset(offset),
    ]);
    return {
      logs: rows.map((row) => ({
        id: row.id,
        tokenId: row.tokenId,
        requestId: row.requestId,
        method: row.method,
        route: row.route,
        operationId: row.operationId ?? undefined,
        accountId: row.accountId ?? undefined,
        groupId: row.groupId ?? undefined,
        statusCode: row.statusCode,
        durationMs: row.durationMs,
        errorCode: row.errorCode ?? undefined,
        createdAt: row.createdAt,
      })),
      total: Number(countRows[0]?.count ?? 0),
    };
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
