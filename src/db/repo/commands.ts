import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { crawlCommands } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';
import type { CrawlCommandKind, CrawlCommandRecord, CrawlCommandStatus } from '../types.js';
import type { QueryResult } from 'pg';

function mapCommand(row: Record<string, unknown> | undefined): CrawlCommandRecord | undefined {
  if (!row) return undefined;
  return {
    id: Number(row.id),
    accountId: String(row.accountId),
    groupId: String(row.groupId),
    kind: String(row.kind) as CrawlCommandKind,
    payloadJson: row.payloadJson == null ? undefined : row.payloadJson,
    status: String(row.status) as CrawlCommandStatus,
    resultJson: row.resultJson == null ? undefined : row.resultJson,
    error: row.error == null ? undefined : String(row.error),
    claimedBy: row.claimedBy == null ? undefined : String(row.claimedBy),
    claimedAt: row.claimedAt == null ? undefined : Number(row.claimedAt),
    expiresAt: Number(row.expiresAt || 0),
    createdAt: Number(row.createdAt || 0),
    updatedAt: Number(row.updatedAt || 0),
  };
}

export class CommandsRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async enqueueCommand(opts: {
    accountId: string;
    groupId: string;
    kind: CrawlCommandKind;
    payloadJson?: unknown;
    ttlSeconds?: number;
  }): Promise<CrawlCommandRecord> {
    const ttlSeconds: number = Math.max(1, Math.floor(opts.ttlSeconds ?? 15));
    await this.expireStale();

    for (let attempt: number = 0; attempt < 2; attempt++) {
      const existing: CrawlCommandRecord | undefined = await this.getActiveCommand(
        opts.accountId,
        opts.groupId,
        opts.kind,
      );
      if (existing) return existing;

      const [inserted]: { id: number }[] = await this.db
        .insert(crawlCommands)
        .values({
          accountId: opts.accountId,
          groupId: opts.groupId,
          kind: opts.kind,
          payloadJson: opts.payloadJson ?? null,
          status: 'pending',
          expiresAt: sql`${nowEpochSql} + ${ttlSeconds}`,
          createdAt: nowEpochSql,
          updatedAt: nowEpochSql,
        })
        .onConflictDoNothing()
        .returning({ id: crawlCommands.id });

      if (inserted) {
        const command: CrawlCommandRecord | undefined = await this.getCommand(Number(inserted.id));
        if (command) return command;
      }

      // A competing command may have completed or expired between the conflict
      // and the active re-read. Re-check once instead of returning undefined.
      await this.expireStale();
    }

    const active: CrawlCommandRecord | undefined = await this.getActiveCommand(
      opts.accountId,
      opts.groupId,
      opts.kind,
    );
    if (active) return active;
    throw new Error(`failed to enqueue crawl command ${opts.kind} for ${opts.accountId}/${opts.groupId}`);
  }

  async getActiveCommand(
    accountId: string,
    groupId: string,
    kind: CrawlCommandKind,
  ): Promise<CrawlCommandRecord | undefined> {
    const rows: (typeof crawlCommands.$inferSelect)[] = await this.db
      .select()
      .from(crawlCommands)
      .where(
        and(
          eq(crawlCommands.accountId, accountId),
          eq(crawlCommands.groupId, groupId),
          eq(crawlCommands.kind, kind),
          inArray(crawlCommands.status, ['pending', 'running']),
        ),
      )
      .orderBy(asc(crawlCommands.createdAt), asc(crawlCommands.id))
      .limit(1);
    return mapCommand(rows[0] as unknown as Record<string, unknown> | undefined);
  }

  async claimDueCommand(accountId: string, owner: string): Promise<CrawlCommandRecord | undefined> {
    await this.expireStale();
    const result: QueryResult<Record<string, unknown>> = await this.db.execute(sql`
      WITH clock AS (
        SELECT ${nowEpochSql} AS now_epoch
      ), picked AS (
        SELECT id FROM crawl_commands, clock
        WHERE account_id = ${accountId}
          AND status = 'pending'
          AND expires_at > clock.now_epoch
        ORDER BY created_at ASC, id ASC
        FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE crawl_commands
      SET status = 'running',
          claimed_by = ${owner},
          claimed_at = clock.now_epoch,
          updated_at = clock.now_epoch
      FROM clock
      WHERE id = (SELECT id FROM picked)
      RETURNING id
    `);
    const id: number | undefined = (result.rows[0] as { id?: number } | undefined)?.id;
    return id == null ? undefined : this.getCommand(Number(id));
  }

  async completeCommand(
    id: number,
    owner: string,
    resultJson: unknown,
  ): Promise<CrawlCommandRecord | undefined> {
    return this.finishCommand(id, owner, 'succeeded', resultJson, null);
  }

  async failCommand(id: number, owner: string, error: string): Promise<CrawlCommandRecord | undefined> {
    return this.finishCommand(id, owner, 'failed', null, error);
  }

  private async finishCommand(
    id: number,
    owner: string,
    status: 'succeeded' | 'failed',
    resultJson: unknown,
    error: string | null,
  ) {
    const expired: SQL<unknown> = sql`${crawlCommands.expiresAt} <= ${nowEpochSql}`;
    await this.db
      .update(crawlCommands)
      .set({
        status: sql`CASE WHEN ${expired} THEN 'expired' ELSE ${status} END`,
        resultJson: sql`CASE WHEN ${expired} THEN NULL ELSE ${resultJson === null ? null : JSON.stringify(resultJson)}::jsonb END`,
        error: sql`CASE WHEN ${expired} THEN 'command expired before collector completed it' ELSE ${error} END`,
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          eq(crawlCommands.id, id),
          eq(crawlCommands.claimedBy, owner),
          eq(crawlCommands.status, 'running'),
        ),
      )
      .execute();
    return this.getCommand(id);
  }

  async expireStale(now?: number): Promise<number> {
    const nowExpr: SQL<number> = now === undefined ? nowEpochSql : sql<number>`${Math.floor(now)}`;
    const rows: { id: number }[] = await this.db
      .update(crawlCommands)
      .set({
        status: 'expired',
        error: sql`CASE
          WHEN ${crawlCommands.status} = 'running' THEN 'command expired before collector completed it'
          ELSE 'command expired before collector claimed it'
        END`,
        updatedAt: nowExpr,
      })
      .where(
        and(
          inArray(crawlCommands.status, ['pending', 'running']),
          sql`${crawlCommands.expiresAt} <= ${nowExpr}`,
        ),
      )
      .returning({ id: crawlCommands.id });
    return rows.length;
  }

  async getCommand(id: number): Promise<CrawlCommandRecord | undefined> {
    const rows: (typeof crawlCommands.$inferSelect)[] = await this.db
      .select()
      .from(crawlCommands)
      .where(eq(crawlCommands.id, id))
      .limit(1);
    return mapCommand(rows[0] as unknown as Record<string, unknown> | undefined);
  }

  async getCommandBacklogAggregates(accountIds?: string[]): Promise<
    Array<{
      accountId: string;
      pendingCommands: number;
    }>
  > {
    if (accountIds?.length === 0) return [];
    const result: QueryResult<Record<string, unknown>> = await this.db.execute(sql`
      SELECT
        account_id AS "accountId",
        count(*) AS "pendingCommands"
      FROM crawl_commands
      WHERE status = 'pending' AND expires_at > ${nowEpochSql}
        AND ${accountIds ? inArray(crawlCommands.accountId, accountIds) : sql`true`}
      GROUP BY account_id
    `);
    return result.rows.map((row) => ({
      accountId: String((row as { accountId?: unknown }).accountId),
      pendingCommands: Number((row as { pendingCommands?: unknown }).pendingCommands || 0),
    }));
  }
}
