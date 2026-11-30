import { and, desc, eq, gt, gte, inArray, isNull, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  parseApiTokenScopes,
  resolveApiTokenStatus,
  type ApiTokenRecord,
  type ApiTokenScope,
} from '../../api-token.js';
import type { AppUserRole } from './auth.js';
import { apiTokenAuditLogs, apiTokens, appUsers } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';

export interface CreateApiTokenInput {
  ownerUserId: string;
  name: string;
  tokenHash: string;
  prefix: string;
  scopes: ApiTokenScope[];
  expiresAt?: number;
}

export interface StoredApiToken extends ApiTokenRecord {
  ownerUserId: string;
  ownerUsername?: string;
  ownerRole?: AppUserRole;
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
  const requestCount: number = row.requestCount;
  const errorCount: number = row.errorCount;
  const totalDurationMs: number = row.totalDurationMs;
  const base: Omit<StoredApiToken, 'ownerUserId' | 'tokenHash' | 'status'> = {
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
    ownerUserId: row.ownerUserId,
    tokenHash: row.tokenHash,
    status: resolveApiTokenStatus({ expiresAt: base.expiresAt, revokedAt: base.revokedAt }),
  };
}

function publicToken(row: ApiTokenRow): ApiTokenRecord {
  const { tokenHash: _tokenHash, ownerUserId: _ownerUserId, ...record }: StoredApiToken = mapStoredToken(row);
  return record;
}

export class ApiTokensRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async create(input: CreateApiTokenInput): Promise<ApiTokenRecord> {
    const [row]: (typeof apiTokens.$inferSelect)[] = await this.db
      .insert(apiTokens)
      .values({
        ownerUserId: input.ownerUserId,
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

  async list(ownerUserId: string): Promise<ApiTokenRecord[]> {
    const rows: (typeof apiTokens.$inferSelect)[] = await this.db
      .select()
      .from(apiTokens)
      .where(eq(apiTokens.ownerUserId, ownerUserId))
      .orderBy(desc(apiTokens.createdAt), desc(apiTokens.id));
    return rows.map(publicToken);
  }

  async get(ownerUserId: string, id: number): Promise<ApiTokenRecord | undefined> {
    const [row]: (typeof apiTokens.$inferSelect)[] = await this.db
      .select()
      .from(apiTokens)
      .where(and(eq(apiTokens.ownerUserId, ownerUserId), eq(apiTokens.id, id)))
      .limit(1);
    return row ? publicToken(row) : undefined;
  }

  /** Internal authentication lookup. Callers must never serialize this record. */
  async findByHash(tokenHash: string): Promise<StoredApiToken | undefined> {
    const [row]: { token: typeof apiTokens.$inferSelect; owner: typeof appUsers.$inferSelect }[] =
      await this.db
        .select({ token: apiTokens, owner: appUsers })
        .from(apiTokens)
        .innerJoin(appUsers, eq(appUsers.id, apiTokens.ownerUserId))
        .where(and(eq(apiTokens.tokenHash, tokenHash), eq(appUsers.status, 'active')))
        .limit(1);
    if (!row) return undefined;
    return {
      ...mapStoredToken(row.token),
      ownerUsername: row.owner.username,
      ownerRole: row.owner.role as AppUserRole,
    };
  }

  /** Recheck established chat connections before delivering an owner's event. */
  async activeReadTokenIds(ownerUserId: string, tokenIds: number[]): Promise<Set<number>> {
    const rows: { id: number }[] = await this.db
      .select({ id: apiTokens.id })
      .from(apiTokens)
      .innerJoin(appUsers, eq(appUsers.id, apiTokens.ownerUserId))
      .where(
        and(
          eq(apiTokens.ownerUserId, ownerUserId),
          inArray(apiTokens.id, [...new Set(tokenIds)]),
          eq(appUsers.status, 'active'),
          isNull(apiTokens.revokedAt),
          or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, Math.floor(Date.now() / 1000))),
          sql`${apiTokens.scopes} @> '["api:read"]'::jsonb`,
        ),
      );
    return new Set(rows.map((row) => row.id));
  }

  /** Persist one completed API call and update the token's cheap summary counters atomically. */
  async recordRequest(input: ApiTokenAuditInput): Promise<void> {
    const durationMs: number = Number.isFinite(input.durationMs)
      ? Math.max(0, Math.min(Math.round(input.durationMs), 2_147_483_647))
      : 0;
    const statusCode: number =
      Number.isInteger(input.statusCode) && input.statusCode >= 100 && input.statusCode <= 599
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

  async listAuditLogs(
    ownerUserId: string,
    tokenId: number,
    options: {
      limit?: number;
      offset?: number;
      from?: number;
      to?: number;
      outcome?: 'all' | 'success' | 'error';
    } = {},
  ): Promise<{ logs: ApiTokenAuditRecord[]; total: number }> {
    const limit: number = Math.max(1, Math.min(Math.floor(options.limit ?? 50), 200));
    const offset: number = Math.max(0, Math.floor(options.offset ?? 0));
    const conditions: SQL[] = [
      eq(apiTokenAuditLogs.tokenId, tokenId),
      eq(apiTokens.ownerUserId, ownerUserId),
    ];
    if (options.from !== undefined) conditions.push(gte(apiTokenAuditLogs.createdAt, options.from));
    if (options.to !== undefined) conditions.push(lte(apiTokenAuditLogs.createdAt, options.to));
    if (options.outcome === 'success') conditions.push(lt(apiTokenAuditLogs.statusCode, 400));
    if (options.outcome === 'error') conditions.push(gte(apiTokenAuditLogs.statusCode, 400));
    const where: SQL<unknown> | undefined = and(...conditions);
    const [countRows, rows]: [{ count: number }[], { audit: typeof apiTokenAuditLogs.$inferSelect }[]] =
      await Promise.all([
        this.db
          .select({ count: sql<number>`count(*)::int` })
          .from(apiTokenAuditLogs)
          .innerJoin(apiTokens, eq(apiTokens.id, apiTokenAuditLogs.tokenId))
          .where(where),
        this.db
          .select({ audit: apiTokenAuditLogs })
          .from(apiTokenAuditLogs)
          .innerJoin(apiTokens, eq(apiTokens.id, apiTokenAuditLogs.tokenId))
          .where(where)
          .orderBy(desc(apiTokenAuditLogs.createdAt), desc(apiTokenAuditLogs.id))
          .limit(limit)
          .offset(offset),
      ]);
    return {
      logs: rows.map(({ audit: row }) => ({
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

  async revoke(ownerUserId: string, id: number): Promise<ApiTokenRecord | undefined> {
    const [row]: (typeof apiTokens.$inferSelect)[] = await this.db
      .update(apiTokens)
      .set({ revokedAt: sql<number>`coalesce(${apiTokens.revokedAt}, extract(epoch from now())::integer)` })
      .where(and(eq(apiTokens.ownerUserId, ownerUserId), eq(apiTokens.id, id)))
      .returning();
    return row ? publicToken(row) : undefined;
  }

  async destroy(ownerUserId: string, id: number): Promise<boolean> {
    const rows: { id: number }[] = await this.db
      .delete(apiTokens)
      .where(and(eq(apiTokens.ownerUserId, ownerUserId), eq(apiTokens.id, id)))
      .returning({ id: apiTokens.id });
    return rows.length > 0;
  }
}
