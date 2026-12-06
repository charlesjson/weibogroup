import {
  getTableColumns,
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  ne,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { assertMessageRange, compareMessageId, isMessageId } from '../../utils/message-id.js';
import { boundOperationalErrorText } from '../../utils/error-summary.js';
import { requireQueryMessagesCount } from '../../weibo/urls.js';
import {
  accounts,
  crawlSessions,
  groups,
  groupMessageCounts,
  groupReadPositions,
  historyJobs,
  messages,
} from '../schema.js';

const incomingGroupRawIsMeaningfullyDifferent: SQL = sql`
  (
    groups.raw_json
    - ARRAY['lastChangeTime', 'show_message_count', 'position', 'online_status']::text[]
  ) IS DISTINCT FROM (
    excluded.raw_json
    - ARRAY['lastChangeTime', 'show_message_count', 'position', 'online_status']::text[]
  )
`;
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';
import {
  mapCrawlSessionRow,
  mapHistoryJobRow,
  type CrawlSessionRecord,
  type GapRecord,
  type GroupRealtimeState,
  type HistoryJobCompletionReason,
  type HistoryJobRecord,
  type HistoryJobStatus,
} from '../types.js';
import { messageIdOrderExpr, messageTimeOrderExpr } from '../utils.js';
import type { QueryResult } from 'pg';

// Indexed extrema avoid re-aggregating an entire group's message history.
const firstVisibleTime: SQL<number | null> = sql<number | null>`(SELECT message_time FROM messages m
  WHERE m.account_id = ${groups.accountId} AND m.group_id = ${groups.groupId}
    AND m.is_deleted = 0 AND m.message_time IS NOT NULL ORDER BY message_time ASC LIMIT 1)`;
const lastVisibleTime: SQL<number | null> = sql<number | null>`(SELECT message_time FROM messages m
  WHERE m.account_id = ${groups.accountId} AND m.group_id = ${groups.groupId}
    AND m.is_deleted = 0 AND m.message_time IS NOT NULL ORDER BY message_time DESC LIMIT 1)`;

const readScope: SQL<unknown> | undefined = and(
  eq(groupReadPositions.accountId, groups.accountId),
  eq(groupReadPositions.groupId, groups.groupId),
  eq(groupReadPositions.ownerUserId, accounts.ownerUserId),
);
const unreadRange: SQL<unknown> = sql`m.account_id = ${groups.accountId} AND m.group_id = ${groups.groupId} AND m.is_deleted = 0
  AND (coalesce(m.message_time,0), ${messageIdOrderExpr(sql`m.message_id`)}, m.message_id) >
    (coalesce(${groupReadPositions.messageTime},-1), ${messageIdOrderExpr(groupReadPositions.messageId)}, ${groupReadPositions.messageId})`;
const readFields = {
  readMessageId: groupReadPositions.messageId,
  readMessageTime: groupReadPositions.messageTime,
  unreadCount:
    sql<number>`CASE WHEN ${groupReadPositions.messageId} IS NULL THEN coalesce(${groupMessageCounts.messageCount},0)
    ELSE (SELECT count(*) FROM messages m WHERE ${unreadRange}) END`.mapWith(Number),
  firstUnreadMessageId: sql<string | null>`(SELECT m.message_id FROM messages m WHERE ${unreadRange}
    ORDER BY coalesce(m.message_time,0), ${messageIdOrderExpr(sql`m.message_id`)}, m.message_id LIMIT 1)`,
} satisfies Record<string, SQLWrapper>;

/**
 * Lease-fencing credential for a terminal history-job transition. Carries the
 * claiming worker's identity and the claim generation it was handed, so a stale
 * worker cannot mutate a job another worker has since re-claimed (defect 2).
 */
export interface HistoryJobFence {
  owner: string;
  claimGeneration: number;
}

export interface HistoryJobFailureOptions {
  completionReason?: HistoryJobCompletionReason;
  cursorMid?: string;
  fetchedCount?: number;
  savedCount?: number;
  pagesDone?: number;
  attempts?: number;
}

export interface GroupListCursor {
  accountId: string;
  displayOrder: number | null;
  name: string;
  groupId: string;
}

export interface GroupListPage {
  groups: Array<Record<string, unknown>>;
  nextCursor?: GroupListCursor;
}

export class GroupsRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  private async insertOwnedHistoryJob(input: {
    accountId: string;
    groupId: string;
    ownerUserId: string;
    jobKind: string;
    requestCount: number;
    requestedPages: number;
    intervalSeconds?: number;
    durationSeconds?: number;
    cursorMid?: string | null;
    payloadJson?: unknown;
    nextRunAt?: number | SQL;
  }): Promise<number | undefined> {
    const payloadJson: string | null =
      input.payloadJson === undefined ? null : JSON.stringify(input.payloadJson);
    const inserted: QueryResult<Record<string, unknown>> = await this.db.execute(sql`
      INSERT INTO history_jobs (
        account_id, group_id, status, job_kind, request_count, requested_pages,
        interval_seconds, duration_seconds, fetched_count, saved_count,
        exhausted, cursor_mid, payload_json, next_run_at, error,
        created_at, started_at, finished_at, updated_at
      )
      SELECT
        ${input.accountId}, ${input.groupId}, 'queued', ${input.jobKind},
        ${input.requestCount}, ${input.requestedPages},
        ${input.intervalSeconds ?? 6}, ${input.durationSeconds ?? 0}, 0, 0,
        0, ${input.cursorMid ?? null}, ${payloadJson}::jsonb, ${input.nextRunAt ?? nowEpochSql}, NULL,
        ${nowEpochSql}, NULL, NULL, ${nowEpochSql}
      FROM groups g
      INNER JOIN accounts a ON a.account_id = g.account_id
      WHERE g.account_id = ${input.accountId}
        AND g.group_id = ${input.groupId}
        AND a.owner_user_id = ${input.ownerUserId}
      ON CONFLICT DO NOTHING
      RETURNING id
    `);
    return inserted.rows[0] ? Number((inserted.rows[0] as { id: unknown }).id) : undefined;
  }

  async currentEpoch(): Promise<number> {
    const result: QueryResult<Record<string, unknown>> = await this.db.execute(
      sql`SELECT ${nowEpochSql} AS "nowEpoch"`,
    );
    return Number((result.rows[0] as { nowEpoch?: unknown } | undefined)?.nowEpoch || 0);
  }

  // ── Groups ─────────────────────────────────────────────────────────────────

  async upsertGroup(
    accountId: string,
    groupId: string,
    name: string,
    rawJson?: unknown,
    tracked = true,
  ): Promise<void> {
    await this.db
      .insert(groups)
      .values({
        accountId,
        groupId,
        name,
        tracked: tracked ? 1 : 0,
        rawJson: rawJson ?? null,
        updatedAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: [groups.accountId, groups.groupId],
        set: {
          name: sql`excluded.name`,
          tracked: sql`CASE WHEN excluded.tracked = 1 THEN 1 ELSE groups.tracked END`,
          rawJson: sql`
            CASE
              WHEN excluded.raw_json IS NOT NULL AND ${incomingGroupRawIsMeaningfullyDifferent}
              THEN excluded.raw_json
              ELSE groups.raw_json
            END
          `,
          updatedAt: nowEpochSql,
        },
        setWhere: sql`
          groups.name IS DISTINCT FROM excluded.name
          OR (excluded.tracked = 1 AND groups.tracked = 0)
          OR (excluded.raw_json IS NOT NULL AND ${incomingGroupRawIsMeaningfullyDifferent})
        `,
      })
      .execute();
  }

  async setGroupTracked(
    accountId: string,
    groupId: string,
    tracked: boolean,
    ownerUserId?: string,
  ): Promise<void> {
    await this.db
      .update(groups)
      .set({ tracked: tracked ? 1 : 0, updatedAt: nowEpochSql })
      .where(
        and(
          eq(groups.accountId, accountId),
          eq(groups.groupId, groupId),
          ownerUserId
            ? inArray(
                groups.accountId,
                this.db
                  .select({ accountId: accounts.accountId })
                  .from(accounts)
                  .where(eq(accounts.ownerUserId, ownerUserId)),
              )
            : undefined,
        ),
      )
      .execute();
  }

  async setGroupOrder(accountId: string, orderedGroupIds: string[], ownerUserId?: string): Promise<void> {
    const uniqueGroupIds: string[] = Array.from(
      new Set(orderedGroupIds.map((id) => id.trim()).filter(Boolean)),
    );
    if (uniqueGroupIds.length === 0) return;

    const orderedRows: SQL<unknown> = sql.join(
      uniqueGroupIds.map((groupId, index) => sql`(${accountId}, ${groupId}, ${index})`),
      sql`, `,
    );

    await this.db.execute(sql`
      UPDATE groups AS g
      SET display_order = ordered.display_order::int,
          updated_at = ${nowEpochSql}
      FROM (VALUES ${orderedRows}) AS ordered(account_id, group_id, display_order)
      WHERE g.account_id = ordered.account_id
        AND g.group_id = ordered.group_id
        AND g.account_id = ${accountId}
        AND (${ownerUserId ?? null}::text IS NULL OR EXISTS (
          SELECT 1 FROM accounts a
          WHERE a.account_id = g.account_id
            AND a.owner_user_id = ${ownerUserId ?? null}
        ))
    `);
  }

  async listGroups(accountId?: string, ownerUserId?: string): Promise<Array<Record<string, unknown>>> {
    const latestSessionSq = this.db
      .select({
        maxId: sql<number>`MAX(${crawlSessions.id})`.as('max_id'),
        accountId: crawlSessions.accountId,
        groupId: crawlSessions.groupId,
      })
      .from(crawlSessions)
      .groupBy(crawlSessions.accountId, crawlSessions.groupId)
      .as('latest_sess') satisfies SQLWrapper;

    return this.db
      .select({
        accountId: groups.accountId,
        groupId: groups.groupId,
        name: groups.name,
        tracked: groups.tracked,
        displayOrder: groups.displayOrder,
        messageCount: sql<number>`coalesce(${groupMessageCounts.messageCount}, 0)`,
        firstMessageTime: firstVisibleTime,
        lastMessageTime: lastVisibleTime,
        newestMid: crawlSessions.sessionNewest,
        oldestMid: crawlSessions.sessionOldest,
        lastPollAt: sql<number | null>`coalesce(${groups.lastPollAt}, ${crawlSessions.lastPollAt})`,
        gapFilledAt: crawlSessions.gapFilledAt,
      })
      .from(groups)
      .innerJoin(accounts, eq(accounts.accountId, groups.accountId))
      .leftJoin(
        groupMessageCounts,
        and(
          eq(groupMessageCounts.accountId, groups.accountId),
          eq(groupMessageCounts.groupId, groups.groupId),
        ),
      )
      .leftJoin(
        latestSessionSq,
        and(eq(latestSessionSq.accountId, groups.accountId), eq(latestSessionSq.groupId, groups.groupId)),
      )
      .leftJoin(crawlSessions, eq(crawlSessions.id, latestSessionSq.maxId))
      .where(
        and(
          accountId ? eq(groups.accountId, accountId) : undefined,
          ownerUserId ? eq(accounts.ownerUserId, ownerUserId) : undefined,
        ),
      )
      .orderBy(
        asc(groups.accountId),
        sql`${groups.displayOrder} ASC NULLS LAST`,
        asc(groups.name),
        asc(groups.groupId),
      )
      .execute() as Promise<Array<Record<string, unknown>>>;
  }

  /** Lightweight selector for command UIs; avoids message-count aggregation. */
  async listOwnedGroupChoices(
    ownerUserId: string,
  ): Promise<Array<{ accountId: string; groupId: string; name: string }>> {
    return this.db
      .select({ accountId: groups.accountId, groupId: groups.groupId, name: groups.name })
      .from(groups)
      .innerJoin(accounts, eq(accounts.accountId, groups.accountId))
      .where(eq(accounts.ownerUserId, ownerUserId))
      .orderBy(
        asc(groups.accountId),
        sql`${groups.displayOrder} ASC NULLS LAST`,
        asc(groups.name),
        asc(groups.groupId),
      );
  }

  /** Keyset-paginated group listing using the same stable display order. */
  async listGroupsPage(options: {
    accountId?: string;
    q?: string;
    ownerUserId?: string;
    limit: number;
    cursor?: GroupListCursor;
  }): Promise<GroupListPage> {
    const limit: number = Math.max(1, Math.floor(options.limit));
    const latestSessionSq = this.db
      .select({
        maxId: sql<number>`MAX(${crawlSessions.id})`.as('max_id'),
        accountId: crawlSessions.accountId,
        groupId: crawlSessions.groupId,
      })
      .from(crawlSessions)
      .groupBy(crawlSessions.accountId, crawlSessions.groupId)
      .as('latest_sess_page') satisfies SQLWrapper;
    const displayOrder: SQL<number> = sql<number>`coalesce(${groups.displayOrder}, 2147483647)`;
    const conditions: SQL[] = [];
    if (options.accountId) conditions.push(eq(groups.accountId, options.accountId));
    if (options.ownerUserId) conditions.push(eq(accounts.ownerUserId, options.ownerUserId));
    if (options.q !== undefined) {
      const pattern: string = `%${options.q.trim().replace(/[%_\\]/g, '\\$&')}%`;
      conditions.push(sql`${groups.name} ILIKE ${pattern} ESCAPE '\\'`);
    }
    if (options.cursor) {
      const cursorDisplayOrder: number = options.cursor.displayOrder ?? 2_147_483_647;
      conditions.push(sql`(
        ${groups.accountId}, ${displayOrder}, ${groups.name}, ${groups.groupId}
      ) > (
        ${options.cursor.accountId}, ${cursorDisplayOrder}, ${options.cursor.name}, ${options.cursor.groupId}
      )`);
    }
    const rows: {
      accountId: string;
      groupId: string;
      name: string;
      tracked: number;
      displayOrder: number | null;
      messageCount: number;
      firstMessageTime: number | null;
      lastMessageTime: number | null;
      newestMid: string | null;
      oldestMid: string | null;
      lastPollAt: number | null;
      gapFilledAt: number | null;
      readMessageId: string | null;
      readMessageTime: number | null;
      unreadCount: number;
      firstUnreadMessageId: string | null;
    }[] = await this.db
      .select({
        ...readFields,
        accountId: groups.accountId,
        groupId: groups.groupId,
        name: groups.name,
        tracked: groups.tracked,
        displayOrder: groups.displayOrder,
        messageCount: sql<number>`coalesce(${groupMessageCounts.messageCount}, 0)`,
        firstMessageTime: firstVisibleTime,
        lastMessageTime: lastVisibleTime,
        newestMid: crawlSessions.sessionNewest,
        oldestMid: crawlSessions.sessionOldest,
        lastPollAt: sql<number | null>`coalesce(${groups.lastPollAt}, ${crawlSessions.lastPollAt})`,
        gapFilledAt: crawlSessions.gapFilledAt,
      })
      .from(groups)
      .innerJoin(accounts, eq(accounts.accountId, groups.accountId))
      .leftJoin(groupReadPositions, readScope)
      .leftJoin(
        groupMessageCounts,
        and(
          eq(groupMessageCounts.accountId, groups.accountId),
          eq(groupMessageCounts.groupId, groups.groupId),
        ),
      )
      .leftJoin(
        latestSessionSq,
        and(eq(latestSessionSq.accountId, groups.accountId), eq(latestSessionSq.groupId, groups.groupId)),
      )
      .leftJoin(crawlSessions, eq(crawlSessions.id, latestSessionSq.maxId))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(
        asc(groups.accountId),
        sql`${groups.displayOrder} ASC NULLS LAST`,
        asc(groups.name),
        asc(groups.groupId),
      )
      .limit(limit + 1)
      .execute();
    const pageRows: ReturnType<typeof rows.slice> = rows.slice(0, limit);
    const last: ReturnType<typeof pageRows.at> = pageRows.at(-1);
    return {
      groups: pageRows as Array<Record<string, unknown>>,
      nextCursor:
        rows.length > limit && last
          ? {
              accountId: last.accountId,
              displayOrder: last.displayOrder,
              name: last.name,
              groupId: last.groupId,
            }
          : undefined,
    };
  }

  // Capture membership, head/tail sampling and date labels in one PostgreSQL snapshot.
  async unreadSnapshot(owner: string, accountId: string, groupId: string, limit: number) {
    const order: SQL<unknown> = sql`coalesce(m.message_time,0), ${messageIdOrderExpr(sql`m.message_id`)}, m.message_id`;
    const result = await this.db.execute<{
      ids: string[];
      total: number;
      earliest: number | null;
      latest: number | null;
    }>(sql`
      SELECT sample.* FROM groups
      JOIN accounts ON accounts.account_id = groups.account_id
      LEFT JOIN group_read_positions ON ${readScope}
      CROSS JOIN LATERAL (
        SELECT coalesce(array_agg(message_id ORDER BY position), ARRAY[]::text[]) AS ids,
          coalesce(max(total),0)::int AS total, min(message_time) AS earliest, max(message_time) AS latest
        FROM (
          SELECT m.message_id, m.message_time, row_number() OVER (ORDER BY ${order}) AS position,
            count(*) OVER () AS total FROM messages m WHERE ${unreadRange}
        ) ranked
        WHERE position <= ${Math.ceil(limit / 2)} OR position > total - ${Math.floor(limit / 2)}
      ) sample
      WHERE accounts.owner_user_id = ${owner} AND groups.account_id = ${accountId} AND groups.group_id = ${groupId}`);
    return result.rows[0];
  }

  async readState(owner: string, accountId: string, groupId: string) {
    const [row]: {
      readMessageId: string | null;
      readMessageTime: number | null;
      unreadCount: number;
      firstUnreadMessageId: string | null;
    }[] = await this.db
      .select(readFields)
      .from(groups)
      .innerJoin(accounts, eq(accounts.accountId, groups.accountId))
      .leftJoin(groupReadPositions, readScope)
      .leftJoin(
        groupMessageCounts,
        and(
          eq(groupMessageCounts.accountId, groups.accountId),
          eq(groupMessageCounts.groupId, groups.groupId),
        ),
      )
      .where(
        and(eq(accounts.ownerUserId, owner), eq(groups.accountId, accountId), eq(groups.groupId, groupId)),
      );
    return row;
  }

  async markRead(owner: string, accountId: string, groupId: string, messageId: string) {
    const result = await this.db.execute<{ found: boolean; advanced: boolean }>(sql`
      WITH candidate AS (
        SELECT a.owner_user_id,m.account_id,m.group_id,m.message_id,coalesce(m.message_time,0) AS message_time
        FROM messages m JOIN accounts a ON a.account_id=m.account_id
        WHERE a.owner_user_id=${owner} AND m.account_id=${accountId} AND m.group_id=${groupId}
          AND m.message_id=${messageId} AND m.is_deleted=0
      ), advanced AS (
        INSERT INTO group_read_positions AS r (owner_user_id,account_id,group_id,message_id,message_time)
        SELECT * FROM candidate
        ON CONFLICT (owner_user_id,account_id,group_id) DO UPDATE
        SET message_id=excluded.message_id, message_time=excluded.message_time
        WHERE (r.message_time,${messageIdOrderExpr(sql`r.message_id`)},r.message_id) <
          (excluded.message_time,${messageIdOrderExpr(sql`excluded.message_id`)},excluded.message_id)
        RETURNING 1
      ) SELECT EXISTS(SELECT 1 FROM candidate) AS found, EXISTS(SELECT 1 FROM advanced) AS advanced`);
    return result.rows[0];
  }

  async markAllRead(owner: string, accountId: string, groupId: string): Promise<{ advanced: boolean }> {
    const [latest] = await this.db
      .select({
        ownerUserId: accounts.ownerUserId,
        accountId: messages.accountId,
        groupId: messages.groupId,
        messageId: messages.messageId,
        messageTime: sql<number>`coalesce(${messages.messageTime}, 0)`.mapWith(Number),
      })
      .from(messages)
      .innerJoin(groups, and(eq(groups.accountId, messages.accountId), eq(groups.groupId, messages.groupId)))
      .innerJoin(accounts, eq(accounts.accountId, groups.accountId))
      .where(
        and(
          eq(accounts.ownerUserId, owner),
          eq(messages.accountId, accountId),
          eq(messages.groupId, groupId),
          eq(messages.isDeleted, 0),
        ),
      )
      .orderBy(
        desc(messageTimeOrderExpr),
        desc(messageIdOrderExpr(messages.messageId)),
        desc(messages.messageId),
      )
      .limit(1);

    if (!latest) return { advanced: false };

    const inserted: Array<{ ownerUserId: string }> = await this.db
      .insert(groupReadPositions)
      .values(latest)
      .onConflictDoUpdate({
        target: [groupReadPositions.ownerUserId, groupReadPositions.accountId, groupReadPositions.groupId],
        set: {
          messageId: sql`excluded.message_id`,
          messageTime: sql`excluded.message_time`,
        },
        setWhere: sql`(${groupReadPositions.messageTime}, ${messageIdOrderExpr(groupReadPositions.messageId)}, ${groupReadPositions.messageId}) < (excluded.message_time, ${messageIdOrderExpr(sql`excluded.message_id`)}, excluded.message_id)`,
      })
      .returning({ ownerUserId: groupReadPositions.ownerUserId });

    return { advanced: inserted.length > 0 };
  }

  async listGroupRealtimeStates(accountId?: string, groupId?: string): Promise<GroupRealtimeState[]> {
    const rows: {
      accountId: string;
      groupId: string;
      quoteRevision: number;
      messageCount: number;
      lastMessageTime: number | null;
      newestMessageId: string | null;
    }[] = await this.db
      .select({
        accountId: groups.accountId,
        groupId: groups.groupId,
        quoteRevision: groups.quoteRevision,
        messageCount: sql<number>`coalesce(${groupMessageCounts.messageCount}, 0)`,
        lastMessageTime: lastVisibleTime,
        newestMessageId: sql<string | null>`(
          SELECT ${messages.messageId}
          FROM ${messages}
          WHERE ${messages.accountId} = ${groups.accountId}
            AND ${messages.groupId} = ${groups.groupId}
            AND ${messages.isDeleted} = 0
          ORDER BY ${messageTimeOrderExpr} DESC,
            ${messageIdOrderExpr(messages.messageId)} DESC,
            ${messages.messageId} DESC
          LIMIT 1
        )`,
      })
      .from(groups)
      .leftJoin(
        groupMessageCounts,
        and(
          eq(groupMessageCounts.accountId, groups.accountId),
          eq(groupMessageCounts.groupId, groups.groupId),
        ),
      )
      .where(
        and(
          accountId ? eq(groups.accountId, accountId) : undefined,
          groupId ? eq(groups.groupId, groupId) : undefined,
        ),
      )
      .orderBy(asc(groups.accountId), asc(groups.groupId))
      .execute();
    return rows.map((row) => ({
      accountId: String(row.accountId),
      groupId: String(row.groupId),
      newestMessageId: row.newestMessageId == null ? undefined : String(row.newestMessageId),
      lastMessageTime: row.lastMessageTime == null ? undefined : Number(row.lastMessageTime),
      messageCount: Number(row.messageCount || 0),
      quoteRevision: Number(row.quoteRevision || 0),
    }));
  }

  async trackedGroups(
    accountId: string,
  ): Promise<Array<{ accountId: string; groupId: string; name: string }>> {
    return this.db
      .select({ accountId: groups.accountId, groupId: groups.groupId, name: groups.name })
      .from(groups)
      .where(and(eq(groups.accountId, accountId), eq(groups.tracked, 1)))
      .orderBy(sql`${groups.displayOrder} ASC NULLS LAST`, asc(groups.name), asc(groups.groupId))
      .execute();
  }

  async getGroup(
    accountId: string,
    groupId: string,
    ownerUserId?: string,
  ): Promise<{ accountId: string; groupId: string; name: string } | undefined> {
    const rows: { accountId: string; groupId: string; name: string }[] = await this.db
      .select({ accountId: groups.accountId, groupId: groups.groupId, name: groups.name })
      .from(groups)
      .innerJoin(accounts, eq(accounts.accountId, groups.accountId))
      .where(
        and(
          eq(groups.accountId, accountId),
          eq(groups.groupId, groupId),
          ownerUserId ? eq(accounts.ownerUserId, ownerUserId) : undefined,
        ),
      )
      .limit(1)
      .execute();
    return rows[0]
      ? {
          accountId: String(rows[0].accountId),
          groupId: String(rows[0].groupId),
          name: String(rows[0].name),
        }
      : undefined;
  }

  /** Narrow owner-scoped projection for collection diagnostics. */
  async getCollectionGroup(accountId: string, groupId: string, ownerUserId: string) {
    const [row] = await this.db
      .select({
        accountId: groups.accountId,
        groupId: groups.groupId,
        tracked: groups.tracked,
        name: groups.name,
      })
      .from(groups)
      .innerJoin(accounts, eq(accounts.accountId, groups.accountId))
      .where(
        and(
          eq(groups.accountId, accountId),
          eq(groups.groupId, groupId),
          eq(accounts.ownerUserId, ownerUserId),
        ),
      )
      .limit(1);
    return row;
  }

  // ── Crawl Sessions ─────────────────────────────────────────────────────────

  async latestSession(accountId: string, groupId: string): Promise<CrawlSessionRecord | undefined> {
    // Order by the monotonic insert sequence (id), NOT wall-clock created_at: a
    // backward host-clock step can stamp a newer session with a smaller created_at
    // and make an older session look latest (bug-2026-07-15 defect 1).
    const rows: (typeof crawlSessions.$inferSelect)[] = await this.db
      .select()
      .from(crawlSessions)
      .where(and(eq(crawlSessions.accountId, accountId), eq(crawlSessions.groupId, groupId)))
      .orderBy(desc(crawlSessions.id))
      .limit(1);
    return mapCrawlSessionRow(rows[0] as unknown as Record<string, unknown> | undefined);
  }

  async listSessions(accountId: string, groupId: string): Promise<CrawlSessionRecord[]> {
    // id order is the authoritative chronological order; findGaps() pairs adjacent
    // sessions in this order, so it must be clock-step-proof (defect 1).
    const rows: (typeof crawlSessions.$inferSelect)[] = await this.db
      .select()
      .from(crawlSessions)
      .where(and(eq(crawlSessions.accountId, accountId), eq(crawlSessions.groupId, groupId)))
      .orderBy(asc(crawlSessions.id))
      .execute();
    return rows
      .map((row) => mapCrawlSessionRow(row as unknown as Record<string, unknown>))
      .filter((row): row is CrawlSessionRecord => Boolean(row));
  }

  async createSession(
    accountId: string,
    groupId: string,
    sessionNewest: string,
    sessionOldest: string,
  ): Promise<CrawlSessionRecord> {
    await this.lockCoverageGroup(accountId, groupId);
    assertMessageRange(sessionNewest, sessionOldest);
    const latest = await this.latestSession(accountId, groupId);
    const empty = latest?.sessionNewest === '0' && latest.sessionOldest === '0';
    const previous = empty
      ? (await this.listSessions(accountId, groupId))
          .filter((s) => isMessageId(s.sessionNewest) && isMessageId(s.sessionOldest))
          .at(-1)
      : latest;
    const gapFilledAt =
      !previous || compareMessageId(sessionOldest, previous.sessionNewest) <= 0 ? nowEpochSql : null;
    if (empty) {
      const [row] = await this.db
        .update(crawlSessions)
        .set({ sessionNewest, sessionOldest, gapFilledAt, updatedAt: nowEpochSql })
        .where(eq(crawlSessions.id, latest.id))
        .returning();
      return mapCrawlSessionRow(row as unknown as Record<string, unknown>)!;
    }
    const [inserted]: (typeof crawlSessions.$inferSelect)[] = await this.db
      .insert(crawlSessions)
      .values({
        accountId,
        groupId,
        sessionNewest,
        sessionOldest,
        gapFilledAt,
        createdAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .returning();
    const session = mapCrawlSessionRow(inserted as unknown as Record<string, unknown>) as CrawlSessionRecord;
    await this.pruneOldSessions(accountId, groupId);
    return session;
  }

  /** Called within the same transaction as the page's message writes. */
  async lockCoverageGroup(accountId: string, groupId: string): Promise<void> {
    await this.db
      .select({ groupId: groups.groupId })
      .from(groups)
      .where(and(eq(groups.accountId, accountId), eq(groups.groupId, groupId)))
      .for('update')
      .execute();
  }

  /** Advance only a continuous latest page; a disjoint page starts a new gap. */
  async recordLatestPageCoverage(
    accountId: string,
    groupId: string,
    newest: string,
    oldest: string,
    requestCount: number,
  ): Promise<void> {
    assertMessageRange(newest, oldest);
    await this.lockCoverageGroup(accountId, groupId);
    const session: CrawlSessionRecord | undefined = await this.latestSession(accountId, groupId);
    if (!session || (session.sessionNewest === '0' && session.sessionOldest === '0')) {
      const materialized = await this.createSession(accountId, groupId, newest, oldest);
      if (materialized.gapFilledAt == null) {
        const gap = (await this.findGaps(accountId, groupId)).find((g) => g.sessionId === materialized.id);
        if (gap) await this.enqueueCatchupJob({ accountId, groupId, ...gap, requestCount });
      }
      return;
    }
    // Delayed/duplicate responses must never regress or split newer coverage.
    if (compareMessageId(newest, session.sessionNewest) <= 0) return;
    if (compareMessageId(oldest, session.sessionNewest) <= 0) {
      await this.db
        .update(crawlSessions)
        .set({ sessionNewest: newest, updatedAt: nowEpochSql })
        .where(eq(crawlSessions.id, session.id))
        .execute();
      return;
    }
    // Persist the new interval and its job atomically. Existing open gaps stay
    // attached to their original sessions, with their original targets.
    const next: CrawlSessionRecord = await this.createSession(accountId, groupId, newest, oldest);
    await this.enqueueCatchupJob({
      accountId,
      groupId,
      sessionId: next.id,
      cursorMid: oldest,
      targetMid: session.sessionNewest,
      requestCount,
    });
  }

  async updateSessionOldest(sessionId: number, sessionOldest: string): Promise<void> {
    if (!isMessageId(sessionOldest)) throw new Error('Invalid history MID');
    await this.db
      .update(crawlSessions)
      .set({
        // Catch-up page persistence can outlive its job lease. If the replacement
        // owner advances the session first, the stale page must not move this
        // durable cursor back toward newer messages when it eventually returns.
        sessionOldest: sql`CASE
          WHEN ${messageIdOrderExpr(sessionOldest)} < ${messageIdOrderExpr(crawlSessions.sessionOldest)}
          THEN ${sessionOldest}
          ELSE ${crawlSessions.sessionOldest}
        END`,
        updatedAt: nowEpochSql,
      })
      .where(eq(crawlSessions.id, sessionId))
      .execute();
  }

  async pruneOldSessions(accountId: string, groupId: string, keepCount = 10): Promise<void> {
    const sessions: CrawlSessionRecord[] = await this.listSessions(accountId, groupId);
    if (sessions.length <= keepCount) return;
    const deepest = await this.oldestCoveredSession(accountId, groupId);
    const candidates: CrawlSessionRecord[] = sessions.slice(0, sessions.length - keepCount);
    const idsToDelete: number[] = candidates
      .filter(
        (session, index) =>
          session.id !== deepest?.id &&
          session.gapFilledAt != null &&
          // An open session needs its immediate predecessor as the durable target.
          // Deleting that predecessor would make the open session row_number=1,
          // hiding the gap from both findGaps() and the reconciler forever.
          sessions[index + 1]?.gapFilledAt != null,
      )
      .map((session) => session.id);
    if (idsToDelete.length === 0) return;
    await this.db.delete(crawlSessions).where(inArray(crawlSessions.id, idsToDelete)).execute();
  }

  async sealGap(sessionId: number): Promise<void> {
    await this.db
      .update(crawlSessions)
      .set({ gapFilledAt: nowEpochSql, updatedAt: nowEpochSql })
      .where(eq(crawlSessions.id, sessionId))
      .execute();
  }

  async findGaps(accountId: string, groupId: string): Promise<GapRecord[]> {
    const sessions = (await this.listSessions(accountId, groupId)).filter(
      (s) => isMessageId(s.sessionNewest) && isMessageId(s.sessionOldest),
    );
    const gaps: GapRecord[] = [];
    for (let i: number = 1; i < sessions.length; i++) {
      if (sessions[i].gapFilledAt == null) {
        gaps.push({
          sessionId: sessions[i].id,
          cursorMid: sessions[i].sessionOldest,
          targetMid: sessions[i - 1].sessionNewest,
        });
      }
    }
    return gaps;
  }

  /** Bound transferred gap rows while counting all open gaps with their true predecessors. */
  async getGapSummary(accountId: string, groupId: string, ownerUserId: string) {
    const result: QueryResult<Record<string, unknown>> = await this.db.execute(sql`
      WITH ordered AS (
        SELECT s.id AS "sessionId", s.session_oldest AS "cursorMid", s.gap_filled_at,
          lag(s.session_newest) OVER (ORDER BY s.id) AS "targetMid"
        FROM crawl_sessions s
        INNER JOIN accounts a ON a.account_id = s.account_id
        WHERE s.account_id = ${accountId} AND s.group_id = ${groupId} AND a.owner_user_id = ${ownerUserId}
          AND s.session_newest <> '0' AND s.session_oldest <> '0'
      ), gaps AS (
        SELECT "sessionId", "cursorMid", "targetMid" FROM ordered
        WHERE "targetMid" IS NOT NULL AND gap_filled_at IS NULL
      )
      SELECT (SELECT count(*) FROM gaps)::int AS total,
        COALESCE((SELECT json_agg(page ORDER BY page."sessionId") FROM
          (SELECT * FROM gaps ORDER BY "sessionId" LIMIT 100) page), '[]'::json) AS gaps
    `);
    const row = result.rows[0] as { total: number; gaps: GapRecord[] };
    return { total: Number(row.total), gaps: row.gaps };
  }

  async getOpenGapCounts(
    accountId?: string,
    ownerUserId?: string,
  ): Promise<Array<{ accountId: string; groupId: string; openGapCount: number }>> {
    const accountFilter: string | null = accountId ?? null;
    const result: QueryResult<Record<string, unknown>> = await this.db.execute(sql`
      SELECT account_id AS "accountId", group_id AS "groupId", count(*) AS "openGapCount"
      FROM (
        SELECT
          s.account_id,
          s.group_id,
          s.gap_filled_at,
          row_number() OVER (PARTITION BY s.account_id, s.group_id ORDER BY s.id ASC) AS rn
        FROM crawl_sessions s
        INNER JOIN accounts a ON a.account_id = s.account_id
        WHERE (${accountFilter}::text IS NULL OR s.account_id = ${accountFilter})
          AND (${ownerUserId ?? null}::text IS NULL OR a.owner_user_id = ${ownerUserId ?? null})
          AND s.session_newest <> '0' AND s.session_oldest <> '0'
      ) sessions
      WHERE rn > 1 AND gap_filled_at IS NULL
      GROUP BY account_id, group_id
    `);
    return result.rows.map((row) => ({
      accountId: String((row as { accountId?: unknown }).accountId),
      groupId: String((row as { groupId?: unknown }).groupId),
      openGapCount: Number((row as { openGapCount?: unknown }).openGapCount || 0),
    }));
  }

  /** Only a REST interval can seed further history. An isolated archived MID proves no range. */
  private async oldestCoveredSession(accountId: string, groupId: string) {
    const [row] = await this.db
      .select()
      .from(crawlSessions)
      .where(
        and(
          eq(crawlSessions.accountId, accountId),
          eq(crawlSessions.groupId, groupId),
          sql`${crawlSessions.sessionOldest} <> '0' AND ${crawlSessions.sessionNewest} <> '0'`,
        ),
      )
      .orderBy(messageIdOrderExpr(crawlSessions.sessionOldest), asc(crawlSessions.id))
      .limit(1);
    return row;
  }

  async historyCursor(accountId: string, groupId: string): Promise<string> {
    return (await this.oldestCoveredSession(accountId, groupId))?.sessionOldest ?? '0';
  }

  async recordHistoryPage(
    accountId: string,
    groupId: string,
    from: string,
    newest: string,
    oldest: string,
    count: number,
  ): Promise<void> {
    assertMessageRange(newest, oldest);
    if (from !== '0' && (!isMessageId(from) || compareMessageId(newest, from) > 0))
      throw new Error('Invalid history page cursor');
    if (from === '0') {
      await this.recordLatestPageCoverage(accountId, groupId, newest, oldest, count);
      const session = await this.latestSession(accountId, groupId);
      if (session)
        await this.db
          .update(crawlSessions)
          .set({ lastHistoryAt: nowEpochSql })
          .where(eq(crawlSessions.id, session.id));
      return;
    }
    // Extend the interval that actually supplied this request's cursor. A concurrent
    // latest poll may have created a newer, disjoint interval in the meantime.
    const rows = await this.db
      .update(crawlSessions)
      .set({
        sessionOldest: sql`case when ${messageIdOrderExpr(oldest)} < ${messageIdOrderExpr(crawlSessions.sessionOldest)} then ${oldest} else ${crawlSessions.sessionOldest} end`,
        lastHistoryAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          eq(crawlSessions.accountId, accountId),
          eq(crawlSessions.groupId, groupId),
          sql`${messageIdOrderExpr(crawlSessions.sessionOldest)} <= ${messageIdOrderExpr(from)}
      AND ${messageIdOrderExpr(crawlSessions.sessionNewest)} >= ${messageIdOrderExpr(from)}`,
        ),
      )
      .returning({ id: crawlSessions.id });
    if (!rows.length) throw new Error('History cursor no longer belongs to a saved REST interval');
  }

  async touchLastPoll(accountId: string, groupId: string): Promise<void> {
    const at = sql<number>`extract(epoch from clock_timestamp())::int`;
    await this.db
      .update(groups)
      .set({ lastPollAt: at })
      .where(and(eq(groups.accountId, accountId), eq(groups.groupId, groupId)));
    const session = await this.latestSession(accountId, groupId);
    if (session)
      await this.db.update(crawlSessions).set({ lastPollAt: at }).where(eq(crawlSessions.id, session.id));
  }

  async getState(
    accountId: string,
    groupId: string,
  ): Promise<{ newestMid?: string; oldestMid?: string; lastPollAt?: number; lastHistoryAt?: number }> {
    const session: CrawlSessionRecord | undefined = await this.latestSession(accountId, groupId);
    if (!session) {
      const [group] = await this.db
        .select({ at: groups.lastPollAt })
        .from(groups)
        .where(and(eq(groups.accountId, accountId), eq(groups.groupId, groupId)));
      return group?.at == null ? {} : { lastPollAt: group.at };
    }
    return {
      newestMid: session.sessionNewest,
      oldestMid: session.sessionOldest,
      lastPollAt: session.lastPollAt,
      lastHistoryAt: session.lastHistoryAt,
    };
  }

  private async ensureStateSession(
    accountId: string,
    groupId: string,
    oldestMidHint?: string,
  ): Promise<CrawlSessionRecord> {
    const existing: CrawlSessionRecord | undefined = await this.latestSession(accountId, groupId);
    if (existing) return existing;
    const boundary = oldestMidHint ?? '0';
    return this.createSession(accountId, groupId, boundary, boundary);
  }

  async advanceOldestMid(
    accountId: string,
    groupId: string,
    oldestMid: string,
    patch: { touchLastHistoryAt?: boolean } = {},
  ): Promise<void> {
    if (oldestMid != null && !isMessageId(oldestMid)) throw new Error('Invalid history MID');
    const session: CrawlSessionRecord = await this.ensureStateSession(accountId, groupId, oldestMid);
    await this.db
      .update(crawlSessions)
      .set({
        sessionOldest: sql`CASE
          WHEN ${messageIdOrderExpr(oldestMid)} < ${messageIdOrderExpr(crawlSessions.sessionOldest)}
          THEN ${oldestMid}
          ELSE ${crawlSessions.sessionOldest}
        END`,
        ...(patch.touchLastHistoryAt ? { lastHistoryAt: nowEpochSql } : {}),
        updatedAt: nowEpochSql,
      })
      .where(eq(crawlSessions.id, session.id))
      .execute();
  }

  async resetCrawlCursor(accountId: string, groupId: string, oldestMid?: string): Promise<void> {
    // Without an existing boundary there is no cursor to reset.
    if (oldestMid === undefined) return;
    if (!isMessageId(oldestMid)) throw new Error('Invalid history MID');
    const session = await this.ensureStateSession(accountId, groupId, oldestMid);
    assertMessageRange(session.sessionNewest, oldestMid);
    const resetTo = oldestMid;
    await this.db
      .update(crawlSessions)
      .set({ sessionOldest: resetTo, updatedAt: nowEpochSql })
      .where(eq(crawlSessions.id, session.id))
      .execute();
  }

  async updateState(
    accountId: string,
    groupId: string,
    patch: { oldestMid?: string; touchLastHistoryAt?: boolean; touchLastPollAt?: boolean },
  ): Promise<void> {
    if (patch.oldestMid == null) {
      if (patch.touchLastHistoryAt) {
        const latest = await this.latestSession(accountId, groupId);
        if (latest)
          await this.db
            .update(crawlSessions)
            .set({ lastHistoryAt: nowEpochSql, updatedAt: nowEpochSql })
            .where(eq(crawlSessions.id, latest.id));
      }
      if (patch.touchLastPollAt) await this.touchLastPoll(accountId, groupId);
      return;
    }
    if (!isMessageId(patch.oldestMid)) throw new Error('Invalid history MID');
    const session: CrawlSessionRecord = await this.ensureStateSession(accountId, groupId, patch.oldestMid);

    if (patch.oldestMid == null && !patch.touchLastHistoryAt && !patch.touchLastPollAt) return;

    // `sessionOldest` must only ever move backwards (toward older messages).
    // Doing the comparison in JS (read-modify-write) races with the other
    // worker on the same session and can regress the cursor; gate it in SQL so
    // a concurrent write can never raise it.
    const oldestGuard: SQL<unknown> | undefined =
      patch.oldestMid != null
        ? sql`CASE
          WHEN ${messageIdOrderExpr(patch.oldestMid)} < ${messageIdOrderExpr(crawlSessions.sessionOldest)}
          THEN ${patch.oldestMid}
          ELSE ${crawlSessions.sessionOldest}
        END`
        : undefined;

    await this.db
      .update(crawlSessions)
      .set({
        ...(oldestGuard != null ? { sessionOldest: oldestGuard } : {}),
        ...(patch.touchLastHistoryAt ? { lastHistoryAt: nowEpochSql } : {}),
        ...(patch.touchLastPollAt
          ? { lastPollAt: sql<number>`extract(epoch from clock_timestamp())::int` }
          : {}),
        updatedAt: nowEpochSql,
      })
      .where(eq(crawlSessions.id, session.id))
      .execute();
  }

  // ── History Jobs ───────────────────────────────────────────────────────────

  async getActiveHistoryJob(
    accountId: string,
    groupId: string,
    ownerUserId?: string,
  ): Promise<HistoryJobRecord | undefined> {
    const rows: (typeof historyJobs.$inferSelect)[] = await this.db
      .select()
      .from(historyJobs)
      .where(
        and(
          eq(historyJobs.accountId, accountId),
          eq(historyJobs.groupId, groupId),
          ownerUserId
            ? inArray(
                historyJobs.accountId,
                this.db
                  .select({ accountId: accounts.accountId })
                  .from(accounts)
                  .where(eq(accounts.ownerUserId, ownerUserId)),
              )
            : undefined,
          inArray(historyJobs.status, ['queued', 'running', 'paused', 'canceling']),
        ),
      )
      .orderBy(desc(historyJobs.createdAt), desc(historyJobs.id))
      .limit(1);
    return mapHistoryJobRow(rows[0] as unknown as Record<string, unknown> | undefined);
  }

  async getActiveHistoryJobForKind(
    accountId: string,
    groupId: string,
    jobKind: string,
    ownerUserId?: string,
  ): Promise<HistoryJobRecord | undefined> {
    const rows: (typeof historyJobs.$inferSelect)[] = await this.db
      .select()
      .from(historyJobs)
      .where(
        and(
          eq(historyJobs.accountId, accountId),
          eq(historyJobs.groupId, groupId),
          eq(historyJobs.jobKind, jobKind),
          ownerUserId
            ? inArray(
                historyJobs.accountId,
                this.db
                  .select({ accountId: accounts.accountId })
                  .from(accounts)
                  .where(eq(accounts.ownerUserId, ownerUserId)),
              )
            : undefined,
          inArray(historyJobs.status, ['queued', 'running', 'paused', 'canceling']),
        ),
      )
      .orderBy(desc(historyJobs.createdAt), desc(historyJobs.id))
      .limit(1);
    return mapHistoryJobRow(rows[0] as unknown as Record<string, unknown> | undefined);
  }

  async enqueueHistoryJob(
    accountId: string,
    groupId: string,
    requestCount: number,
    requestedPages?: number,
  ): Promise<HistoryJobRecord>;
  async enqueueHistoryJob(
    accountId: string,
    groupId: string,
    requestCount: number,
    requestedPages: number,
    ownerUserId: string,
  ): Promise<HistoryJobRecord | undefined>;
  async enqueueHistoryJob(
    accountId: string,
    groupId: string,
    requestCount: number,
    requestedPages = 1,
    ownerUserId?: string,
  ): Promise<HistoryJobRecord | undefined> {
    requireQueryMessagesCount(requestCount, 'history job requestCount');
    const existing: HistoryJobRecord | undefined = await this.getActiveHistoryJobForKind(
      accountId,
      groupId,
      'manual',
      ownerUserId,
    );
    if (existing) return existing;

    const cursorMid = await this.historyCursor(accountId, groupId);
    // onConflictDoNothing + the partial unique index close the select-then-insert
    // race (F-DEDUP): two concurrent enqueues yield exactly one active job.
    let insertedId: number | undefined;
    if (ownerUserId) {
      insertedId = await this.insertOwnedHistoryJob({
        accountId,
        groupId,
        ownerUserId,
        jobKind: 'manual',
        requestCount,
        requestedPages,
        cursorMid,
      });
    } else {
      const [inserted]: { id: number }[] = await this.db
        .insert(historyJobs)
        .values({
          accountId,
          groupId,
          status: 'queued',
          jobKind: 'manual',
          requestCount,
          requestedPages,
          fetchedCount: 0,
          savedCount: 0,
          exhausted: 0,
          cursorMid,
          error: null,
          createdAt: nowEpochSql,
          startedAt: null,
          finishedAt: null,
          updatedAt: nowEpochSql,
        })
        .onConflictDoNothing()
        .returning({ id: historyJobs.id });
      insertedId = inserted?.id;
    }

    if (insertedId == null) return this.getActiveHistoryJobForKind(accountId, groupId, 'manual', ownerUserId);
    return this.getHistoryJob(Number(insertedId), ownerUserId);
  }

  /**
   * Enqueue a deep backfill: walk backwards to the very beginning of a group's
   * history (like `npm run history --group …`). Unlike a manual job it has no page
   * cap — the collector runs it until the group is exhausted or the operator stops
   * it. Returns any already-active job to avoid stacking duplicate crawls.
   */
  async enqueueBackfillJob(
    accountId: string,
    groupId: string,
    options?: { requestCount?: number; intervalSeconds?: number; durationSeconds?: number },
  ): Promise<HistoryJobRecord>;
  async enqueueBackfillJob(
    accountId: string,
    groupId: string,
    options: { requestCount?: number; intervalSeconds?: number; durationSeconds?: number },
    ownerUserId: string,
  ): Promise<HistoryJobRecord | undefined>;
  async enqueueBackfillJob(
    accountId: string,
    groupId: string,
    options: { requestCount?: number; intervalSeconds?: number; durationSeconds?: number } = {},
    ownerUserId?: string,
  ): Promise<HistoryJobRecord | undefined> {
    const existing: HistoryJobRecord | undefined = await this.getActiveHistoryJobForKind(
      accountId,
      groupId,
      'backfill',
      ownerUserId,
    );
    if (existing) return existing;

    const requestCount: number = requireQueryMessagesCount(
      Math.floor(options.requestCount ?? 20),
      'backfill requestCount',
    );
    const intervalSeconds: number = Math.max(1, Math.min(Math.floor(options.intervalSeconds ?? 6), 3600));
    const durationSeconds: number = Math.max(0, Math.min(Math.floor(options.durationSeconds ?? 0), 604800));

    const cursorMid = await this.historyCursor(accountId, groupId);
    let insertedId: number | undefined;
    if (ownerUserId) {
      insertedId = await this.insertOwnedHistoryJob({
        accountId,
        groupId,
        ownerUserId,
        jobKind: 'backfill',
        requestCount,
        requestedPages: 0,
        intervalSeconds,
        durationSeconds,
        cursorMid,
      });
    } else {
      const [inserted]: { id: number }[] = await this.db
        .insert(historyJobs)
        .values({
          accountId,
          groupId,
          status: 'queued',
          jobKind: 'backfill',
          requestCount,
          requestedPages: 0,
          intervalSeconds,
          durationSeconds,
          fetchedCount: 0,
          savedCount: 0,
          exhausted: 0,
          cursorMid,
          error: null,
          createdAt: nowEpochSql,
          startedAt: null,
          finishedAt: null,
          updatedAt: nowEpochSql,
        })
        .onConflictDoNothing()
        .returning({ id: historyJobs.id });
      insertedId = inserted?.id;
    }

    if (insertedId == null)
      return this.getActiveHistoryJobForKind(accountId, groupId, 'backfill', ownerUserId);
    return this.getHistoryJob(Number(insertedId), ownerUserId);
  }

  async hasCompletedInitialBackfillJob(accountId: string, groupId: string): Promise<boolean> {
    const rows: { id: number }[] = await this.db
      .select({ id: historyJobs.id })
      .from(historyJobs)
      .where(
        and(
          eq(historyJobs.accountId, accountId),
          eq(historyJobs.groupId, groupId),
          eq(historyJobs.jobKind, 'initial-backfill'),
          inArray(historyJobs.status, ['succeeded', 'running', 'paused', 'queued', 'canceling']),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  async enqueueInitialBackfillJob(
    accountId: string,
    groupId: string,
    options: { requestCount?: number; requestedPages?: number; intervalSeconds?: number } = {},
  ): Promise<HistoryJobRecord> {
    const existing: HistoryJobRecord | undefined = await this.getActiveHistoryJobForKind(
      accountId,
      groupId,
      'initial-backfill',
    );
    if (existing) return existing;

    const requestCount: number = requireQueryMessagesCount(
      Math.floor(options.requestCount ?? 20),
      'initial backfill requestCount',
    );
    const requestedPages: number = Math.max(1, Math.min(Math.floor(options.requestedPages ?? 30), 10_000));
    const intervalSeconds: number = Math.max(1, Math.min(Math.floor(options.intervalSeconds ?? 6), 3600));
    const cursorMid = await this.historyCursor(accountId, groupId);
    const [inserted]: { id: number }[] = await this.db
      .insert(historyJobs)
      .values({
        accountId,
        groupId,
        status: 'queued',
        jobKind: 'initial-backfill',
        requestCount,
        requestedPages,
        intervalSeconds,
        fetchedCount: 0,
        savedCount: 0,
        exhausted: 0,
        cursorMid,
        payloadJson: { pageBudget: requestedPages },
        error: null,
        createdAt: nowEpochSql,
        startedAt: null,
        finishedAt: null,
        updatedAt: nowEpochSql,
      })
      .onConflictDoNothing()
      .returning({ id: historyJobs.id });

    if (!inserted)
      return (await this.getActiveHistoryJobForKind(
        accountId,
        groupId,
        'initial-backfill',
      )) as HistoryJobRecord;
    return (await this.getHistoryJob(Number(inserted.id))) as HistoryJobRecord;
  }

  async enqueueProfileSyncJob(
    accountId: string,
    groupId: string,
    options?: {
      intervalSeconds?: number;
      nextRunAt?: number;
      nextRunDelaySeconds?: number;
      payloadJson?: unknown;
    },
  ): Promise<HistoryJobRecord>;
  async enqueueProfileSyncJob(
    accountId: string,
    groupId: string,
    options: {
      intervalSeconds?: number;
      nextRunAt?: number;
      nextRunDelaySeconds?: number;
      payloadJson?: unknown;
    },
    ownerUserId: string,
  ): Promise<HistoryJobRecord | undefined>;
  async enqueueProfileSyncJob(
    accountId: string,
    groupId: string,
    options: {
      intervalSeconds?: number;
      nextRunAt?: number;
      nextRunDelaySeconds?: number;
      payloadJson?: unknown;
    } = {},
    ownerUserId?: string,
  ): Promise<HistoryJobRecord | undefined> {
    const existing: HistoryJobRecord | undefined = await this.getActiveHistoryJobForKind(
      accountId,
      groupId,
      'profile-sync',
      ownerUserId,
    );
    if (existing) return existing;

    const intervalSeconds: number = Math.max(
      1,
      Math.min(Math.floor(options.intervalSeconds ?? 86_400), 86_400),
    );
    const nextRunAt: number | SQL<number> =
      options.nextRunDelaySeconds != null
        ? sql<number>`${nowEpochSql} + ${Math.max(0, Math.floor(options.nextRunDelaySeconds))}`
        : (options.nextRunAt ?? nowEpochSql);
    let insertedId: number | undefined;
    if (ownerUserId) {
      insertedId = await this.insertOwnedHistoryJob({
        accountId,
        groupId,
        ownerUserId,
        jobKind: 'profile-sync',
        requestCount: 0,
        requestedPages: 1,
        intervalSeconds,
        payloadJson: options.payloadJson ?? { intervalSeconds },
        nextRunAt,
      });
    } else {
      const [inserted]: { id: number }[] = await this.db
        .insert(historyJobs)
        .values({
          accountId,
          groupId,
          status: 'queued',
          jobKind: 'profile-sync',
          requestCount: 0,
          requestedPages: 1,
          intervalSeconds,
          fetchedCount: 0,
          savedCount: 0,
          exhausted: 0,
          cursorMid: null,
          payloadJson: options.payloadJson ?? { intervalSeconds },
          nextRunAt,
          error: null,
          createdAt: nowEpochSql,
          startedAt: null,
          finishedAt: null,
          updatedAt: nowEpochSql,
        })
        .onConflictDoNothing()
        .returning({ id: historyJobs.id });
      insertedId = inserted?.id;
    }

    if (insertedId == null)
      return this.getActiveHistoryJobForKind(accountId, groupId, 'profile-sync', ownerUserId);
    return this.getHistoryJob(Number(insertedId), ownerUserId);
  }

  async enqueueCatchupJob(opts: {
    accountId: string;
    groupId: string;
    cursorMid: string;
    targetMid: string;
    sessionId: number;
    requestCount: number;
    nextRunDelaySeconds?: number;
  }): Promise<HistoryJobRecord> {
    assertMessageRange(opts.cursorMid, opts.targetMid);
    // The reconciler backs off requeues of a gap the upstream keeps starving, so a
    // permanently-unavailable gap retries forever but cheaply (defect 3/5).
    const nextRunAt: SQL<number> =
      opts.nextRunDelaySeconds != null
        ? sql<number>`${nowEpochSql} + ${Math.max(0, Math.floor(opts.nextRunDelaySeconds))}`
        : nowEpochSql;
    // A concurrent worker can insert and finish between our ON CONFLICT and
    // follow-up read. Retry the invariant a few times instead of returning an
    // unsound `undefined as HistoryJobRecord`; the watchdog will retry the whole
    // pass if extreme churn persists.
    for (let attempt: number = 0; attempt < 3; attempt++) {
      const existing: HistoryJobRecord | undefined = await this.getActiveCatchupJobForSession(opts.sessionId);
      if (existing) return existing;
      const [inserted]: { id: number }[] = await this.db
        .insert(historyJobs)
        .values({
          accountId: opts.accountId,
          groupId: opts.groupId,
          status: 'queued',
          jobKind: 'catchup',
          requestCount: opts.requestCount,
          requestedPages: 0,
          fetchedCount: 0,
          savedCount: 0,
          exhausted: 0,
          cursorMid: opts.cursorMid,
          targetMid: opts.targetMid,
          sessionId: opts.sessionId,
          nextRunAt,
          error: null,
          createdAt: nowEpochSql,
          startedAt: null,
          finishedAt: null,
          updatedAt: nowEpochSql,
        })
        .onConflictDoNothing()
        .returning({ id: historyJobs.id });
      if (inserted) {
        const created: HistoryJobRecord | undefined = await this.getHistoryJob(Number(inserted.id));
        if (created) return created;
      }
      const winner: HistoryJobRecord | undefined = await this.getActiveCatchupJobForSession(opts.sessionId);
      if (winner) return winner;
    }
    throw new Error(`could not establish active catch-up job for session ${opts.sessionId}`);
  }

  /**
   * Count catch-up jobs that reached a terminal state for a session. The gap
   * reconciler uses this to back off requeues: a gap the upstream keeps starving
   * (repeated `source-exhausted`) is retried on an ever-longer, capped delay
   * instead of hammering a dead history endpoint (defect 3/5).
   */
  async countTerminalCatchupJobsForSession(sessionId: number): Promise<number> {
    const rows: { cnt: number }[] = await this.db
      .select({ cnt: sql<number>`count(*)` })
      .from(historyJobs)
      .where(
        and(
          eq(historyJobs.sessionId, sessionId),
          eq(historyJobs.jobKind, 'catchup'),
          inArray(historyJobs.status, ['succeeded', 'failed', 'canceled']),
        ),
      )
      .limit(1);
    return Number(rows[0]?.cnt ?? 0);
  }

  /**
   * Every (account, group) that has at least one open gap — a non-first crawl
   * session with `gap_filled_at IS NULL`. The reconciler walks only these groups
   * so it never scans healthy ones (defect 5: continuous gap→job invariant).
   */
  async listGroupsWithOpenGaps(accountId: string): Promise<Array<{ accountId: string; groupId: string }>> {
    const result: QueryResult<Record<string, unknown>> = await this.db.execute(sql`
      SELECT DISTINCT account_id AS "accountId", group_id AS "groupId"
      FROM (
        SELECT
          account_id,
          group_id,
          gap_filled_at,
          row_number() OVER (PARTITION BY account_id, group_id ORDER BY id ASC) AS rn
        FROM crawl_sessions
        WHERE account_id = ${accountId} AND session_newest <> '0' AND session_oldest <> '0'
      ) sessions
      WHERE rn > 1 AND gap_filled_at IS NULL
    `);
    return result.rows.map((row) => ({
      accountId: String((row as { accountId?: unknown }).accountId),
      groupId: String((row as { groupId?: unknown }).groupId),
    }));
  }

  async getActiveCatchupJobForSession(sessionId: number): Promise<HistoryJobRecord | undefined> {
    const rows: (typeof historyJobs.$inferSelect)[] = await this.db
      .select()
      .from(historyJobs)
      .where(
        and(
          eq(historyJobs.sessionId, sessionId),
          inArray(historyJobs.status, ['queued', 'running', 'paused', 'canceling']),
        ),
      )
      .limit(1);
    return mapHistoryJobRow(rows[0] as unknown as Record<string, unknown> | undefined);
  }

  /**
   * Claim the next due job for one page of work (single-page quantum).
   *
   * A job is due when `next_run_at` has passed and no other worker holds an
   * unexpired lease on it. `queued` jobs start running; `running` jobs that were
   * released after a page (or whose worker crashed — lease expired) are resumed;
   * `canceling` jobs are claimed with top priority so the operator's stop is
   * sealed promptly. Crash recovery is lease expiry — there is no bulk reset.
   */
  async claimDueHistoryJob(
    accountId: string,
    owner: string,
    leaseSeconds = 120,
    futureReclaimGraceSeconds = 3600,
    onlyCanceling = false,
  ): Promise<HistoryJobRecord | undefined> {
    const leaseTtl: number = Math.max(1, Math.floor(leaseSeconds));
    const suspiciousLeaseSeconds: number = Math.max(900, leaseTtl * 10);
    const suspiciousFutureGraceSeconds: number = Math.max(3600, Math.floor(futureReclaimGraceSeconds));
    const result: QueryResult<Record<string, unknown>> = await this.db.execute(sql`
      WITH clock AS (
        SELECT ${nowEpochSql} AS now_epoch
      ), picked AS (
        SELECT id
        FROM history_jobs, clock
        WHERE account_id = ${accountId}
          AND status IN ('queued', 'running', 'canceling')
          AND (${onlyCanceling} = false OR status = 'canceling')
          -- Do not start a long enrichment batch in the short pacing gap
          -- between catch-up pages. Reserve one lease window; paused or distant
          -- retry jobs do not prevent profiles from making progress.
          AND (job_kind <> 'profile-sync' OR status = 'canceling' OR NOT EXISTS (
            SELECT 1 FROM history_jobs urgent
            WHERE urgent.account_id = ${accountId}
              AND urgent.job_kind = 'catchup'
              AND urgent.status IN ('queued', 'running')
              AND urgent.next_run_at <= clock.now_epoch + ${leaseTtl}
          ))
          AND (
            status = 'canceling'
            OR next_run_at <= clock.now_epoch
            OR (
              status IN ('queued', 'running')
              -- Reclaimable when nobody is actively working it: released between
              -- pages (lease cleared) or crashed/wedged (lease expired). A live
              -- unexpired foreign lease still blocks via the outer lease guard.
              AND (status = 'queued' OR lease_owner IS NULL OR lease_expires_at <= clock.now_epoch)
              AND next_run_at > clock.now_epoch + CASE
                WHEN job_kind = 'catchup' THEN ${suspiciousFutureGraceSeconds}
                WHEN job_kind IN ('manual', 'initial-backfill', 'backfill') THEN greatest(interval_seconds, 1) + ${suspiciousFutureGraceSeconds}
                ELSE greatest(interval_seconds, 3600) + ${suspiciousFutureGraceSeconds}
              END
            )
          )
          AND (
            lease_expires_at IS NULL
            OR lease_expires_at <= clock.now_epoch
            OR lease_owner = ${owner}
            OR lease_expires_at > clock.now_epoch + ${suspiciousLeaseSeconds}
          )
        ORDER BY
          CASE
            WHEN status = 'canceling' THEN 0
            WHEN job_kind = 'catchup' THEN 1
            WHEN job_kind = 'manual' THEN 2
            WHEN job_kind IN ('initial-backfill', 'backfill') THEN 3
            ELSE 4
          END,
          next_run_at ASC, updated_at ASC, id ASC
        FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE history_jobs
      SET status = CASE WHEN status = 'queued' THEN 'running' ELSE status END,
          started_at = coalesce(started_at, clock.now_epoch),
          lease_owner = ${owner}, lease_expires_at = clock.now_epoch + ${leaseTtl},
          -- Fencing token: every claim gets a fresh generation so a stale worker's
          -- terminal transition (from a prior claim) no longer matches (defect 2).
          claim_generation = claim_generation + 1,
          finished_at = NULL, error = NULL, updated_at = clock.now_epoch
      FROM clock
      WHERE id = (SELECT id FROM picked)
      RETURNING
        history_jobs.id AS "id",
        history_jobs.account_id AS "accountId",
        history_jobs.group_id AS "groupId",
        history_jobs.status AS "status",
        history_jobs.job_kind AS "jobKind",
        history_jobs.request_count AS "requestCount",
        history_jobs.requested_pages AS "requestedPages",
        history_jobs.interval_seconds AS "intervalSeconds",
        history_jobs.duration_seconds AS "durationSeconds",
        history_jobs.fetched_count AS "fetchedCount",
        history_jobs.saved_count AS "savedCount",
        history_jobs.exhausted AS "exhausted",
        history_jobs.cursor_mid AS "cursorMid",
        history_jobs.target_mid AS "targetMid",
        history_jobs.session_id AS "sessionId",
        history_jobs.payload_json AS "payloadJson",
        history_jobs.error AS "error",
        history_jobs.lease_owner AS "leaseOwner",
        history_jobs.lease_expires_at AS "leaseExpiresAt",
        history_jobs.claim_generation AS "claimGeneration",
        history_jobs.next_run_at AS "nextRunAt",
        history_jobs.attempts AS "attempts",
        history_jobs.pages_done AS "pagesDone",
        history_jobs.completion_reason AS "completionReason",
        history_jobs.created_at AS "createdAt",
        history_jobs.started_at AS "startedAt",
        history_jobs.finished_at AS "finishedAt",
        history_jobs.updated_at AS "updatedAt"
    `);
    return mapHistoryJobRow(result.rows[0] as Record<string, unknown> | undefined);
  }

  /**
   * Release a claimed job after one page: persist progress, clear the lease, and
   * schedule the next quantum via `next_run_at` (pacing lives in the queue, not
   * in worker sleeps). Owner/generation/expiry-fenced so a worker whose lease
   * expired mid-page cannot clobber a later claim, even if the owner is reused.
   */
  async releaseHistoryJob(
    id: number,
    fence: HistoryJobFence,
    patch: {
      nextRunAt: number;
      nextRunDelaySeconds?: number;
      fetchedCount?: number;
      savedCount?: number;
      pagesDone?: number;
      attempts?: number;
      cursorMid?: string;
      payloadJson?: unknown;
    },
  ): Promise<boolean> {
    const nextRunAt: number | SQL<number> =
      patch.nextRunDelaySeconds != null
        ? sql<number>`${nowEpochSql} + ${Math.max(0, Math.floor(patch.nextRunDelaySeconds))}`
        : patch.nextRunAt;
    const result: { id: number }[] = await this.db
      .update(historyJobs)
      .set({
        leaseOwner: null,
        leaseExpiresAt: null,
        nextRunAt,
        ...(patch.fetchedCount !== undefined ? { fetchedCount: patch.fetchedCount } : {}),
        ...(patch.savedCount !== undefined ? { savedCount: patch.savedCount } : {}),
        ...(patch.pagesDone !== undefined ? { pagesDone: patch.pagesDone } : {}),
        ...(patch.attempts !== undefined ? { attempts: patch.attempts } : {}),
        ...(patch.cursorMid !== undefined ? { cursorMid: patch.cursorMid } : {}),
        ...(patch.payloadJson !== undefined ? { payloadJson: patch.payloadJson } : {}),
        updatedAt: nowEpochSql,
      })
      .where(this.historyJobFenceCondition(id, fence, ['running', 'canceling']))
      .returning({ id: historyJobs.id });
    return result.length > 0;
  }

  /**
   * Every mutation driven by a claimed quantum carries the claiming worker's
   * owner + generation. Requiring the fence at the type boundary prevents a new
   * caller from accidentally re-introducing an id-only terminal transition.
   */
  private historyJobFenceCondition(
    id: number,
    fence: HistoryJobFence,
    fencedStatuses: HistoryJobStatus[] = ['running'],
  ): SQL {
    return and(
      eq(historyJobs.id, id),
      eq(historyJobs.leaseOwner, fence.owner),
      eq(historyJobs.claimGeneration, fence.claimGeneration),
      // The generation protects against a later re-claim. The expiry check also
      // rejects a stale return before the replacement worker has claimed yet.
      gt(historyJobs.leaseExpiresAt, nowEpochSql),
      inArray(historyJobs.status, fencedStatuses),
    )!;
  }

  async completeHistoryJob(
    id: number,
    patch: {
      fetchedCount: number;
      savedCount: number;
      exhausted: boolean;
      cursorMid?: string;
      error?: string;
      pagesDone?: number;
      completionReason?: HistoryJobCompletionReason;
    },
    fence: HistoryJobFence,
  ): Promise<HistoryJobRecord | undefined> {
    const status: 'succeeded' | 'failed' = patch.error ? 'failed' : 'succeeded';
    const result: { id: number }[] = await this.db
      .update(historyJobs)
      .set({
        status,
        fetchedCount: patch.fetchedCount,
        savedCount: patch.savedCount,
        exhausted: patch.exhausted ? 1 : 0,
        // An omitted cursor means "leave the durable cursor alone". Clearing it
        // on a terminal/error path would destroy resumability.
        ...(patch.cursorMid !== undefined ? { cursorMid: patch.cursorMid } : {}),
        ...(patch.pagesDone !== undefined ? { pagesDone: patch.pagesDone } : {}),
        completionReason: patch.completionReason ?? (patch.error ? 'error' : null),
        leaseOwner: null,
        leaseExpiresAt: null,
        error: patch.error ? boundOperationalErrorText(patch.error) : null,
        finishedAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          this.historyJobFenceCondition(id, fence, ['running']),
          // Repository-level invariant: an open-gap catch-up can only be green
          // after reaching its target. Future callers cannot accidentally revive
          // the old succeeded/exhausted false-success state.
          or(
            ne(historyJobs.jobKind, 'catchup'),
            eq(sql`${patch.completionReason ?? null}`, 'target-reached'),
          ),
        ),
      )
      .returning({ id: historyJobs.id });
    if (result.length === 0) return undefined;
    return this.getHistoryJob(id);
  }

  async failHistoryJob(
    id: number,
    error: string,
    options: HistoryJobFailureOptions,
    fence: HistoryJobFence,
  ): Promise<HistoryJobRecord | undefined> {
    const result: { id: number }[] = await this.db
      .update(historyJobs)
      .set({
        status: 'failed',
        error: boundOperationalErrorText(error),
        completionReason: options.completionReason ?? 'error',
        ...(options.cursorMid !== undefined ? { cursorMid: options.cursorMid } : {}),
        ...(options.fetchedCount !== undefined ? { fetchedCount: options.fetchedCount } : {}),
        ...(options.savedCount !== undefined ? { savedCount: options.savedCount } : {}),
        ...(options.pagesDone !== undefined ? { pagesDone: options.pagesDone } : {}),
        ...(options.attempts !== undefined ? { attempts: options.attempts } : {}),
        leaseOwner: null,
        leaseExpiresAt: null,
        finishedAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .where(this.historyJobFenceCondition(id, fence, ['running']))
      .returning({ id: historyJobs.id });
    if (result.length === 0) return undefined;
    return this.getHistoryJob(id);
  }

  /**
   * Finalize running jobs whose duration budget has elapsed but which are not
   * actively leased. The per-page quantum enforces the deadline while it runs
   * (history.ts), but a job paused by an open circuit breaker (or a dead worker)
   * is never claimed, so its deadline never fires and it shows `running`
   * forever. This sweep — driven by the breaker-independent maintenance pass —
   * closes that gap. The `lease_owner IS NULL OR lease_expires_at <= now` guard
   * leaves any actively-processing job to the quantum, so the two never race.
   */
  async expireOverdueDurationJobs(accountId: string, now?: number): Promise<HistoryJobRecord[]> {
    const result: QueryResult<Record<string, unknown>> = await this.db.execute(sql`
      WITH clock AS (
        SELECT coalesce(${now === undefined ? null : Math.floor(now)}::bigint, ${nowEpochSql}) AS now_epoch
      )
      UPDATE history_jobs
      SET status = 'succeeded',
          completion_reason = 'duration',
          lease_owner = NULL,
          lease_expires_at = NULL,
          finished_at = clock.now_epoch,
          updated_at = clock.now_epoch
      FROM clock
      WHERE account_id = ${accountId}
        AND status = 'running'
        AND job_kind <> 'catchup'
        AND duration_seconds > 0
        AND started_at IS NOT NULL
        AND started_at + duration_seconds <= clock.now_epoch
        AND (lease_owner IS NULL OR lease_expires_at <= clock.now_epoch)
      RETURNING id
    `);
    const ids: number[] = result.rows
      .map((row) => Number((row as { id?: number }).id))
      .filter((id) => Number.isFinite(id));
    const jobs: (HistoryJobRecord | undefined)[] = await Promise.all(ids.map((id) => this.getHistoryJob(id)));
    return jobs.filter((job): job is HistoryJobRecord => Boolean(job));
  }

  /**
   * Repair active jobs whose persisted timestamps came from a wrong host clock.
   *
   * DB `now()` is the durable time source, but when the whole host boots with a
   * bad clock (2026-07-15: RTC held local time, read as UTC, NTP stepped −8h)
   * PostgreSQL itself writes future epochs. `created_at`/`started_at`/
   * `updated_at` are write-time stamps that can never legitimately exceed now;
   * finding one in the future proves the row was written under a bad clock, so
   * its schedule from the same regime is clamped due as well. `next_run_at`
   * alone is otherwise only clamped beyond the same kind-specific horizon
   * `claimDueHistoryJob` treats as suspicious, so legitimate periodic schedules
   * (profile-sync +24h) are never touched. Far-future leases are cleared for
   * the same reason. Runs on the breaker-independent maintenance cadence.
   */
  async reconcileClockSkewedHistoryJobs(
    accountId: string,
    now?: number,
    graceSeconds = 3600,
  ): Promise<HistoryJobRecord[]> {
    const writeAllowanceSeconds = 60 satisfies number;
    const grace: number = Math.max(60, Math.floor(graceSeconds));
    const result: QueryResult<Record<string, unknown>> = await this.db.execute(sql`
      WITH clock AS (
        SELECT coalesce(${now ?? null}::bigint, ${nowEpochSql}) AS now_epoch
      )
      UPDATE history_jobs
      SET created_at = least(created_at, clock.now_epoch),
          started_at = CASE WHEN started_at > clock.now_epoch THEN clock.now_epoch ELSE started_at END,
          next_run_at = CASE
            WHEN created_at > clock.now_epoch + ${writeAllowanceSeconds}
              OR started_at > clock.now_epoch + ${writeAllowanceSeconds}
              OR updated_at > clock.now_epoch + ${writeAllowanceSeconds}
              OR next_run_at > clock.now_epoch + CASE
                WHEN job_kind = 'catchup' THEN ${grace}
                WHEN job_kind IN ('manual', 'initial-backfill', 'backfill') THEN greatest(interval_seconds, 1) + ${grace}
                ELSE greatest(interval_seconds, 3600) + ${grace}
              END
            THEN least(next_run_at, clock.now_epoch)
            ELSE next_run_at
          END,
          lease_owner = CASE WHEN lease_expires_at > clock.now_epoch + ${grace} THEN NULL ELSE lease_owner END,
          lease_expires_at = CASE WHEN lease_expires_at > clock.now_epoch + ${grace} THEN NULL ELSE lease_expires_at END,
          updated_at = clock.now_epoch
      FROM clock
      WHERE account_id = ${accountId}
        AND status IN ('queued', 'running', 'paused', 'canceling')
        AND (
          created_at > clock.now_epoch + ${writeAllowanceSeconds}
          OR started_at > clock.now_epoch + ${writeAllowanceSeconds}
          OR updated_at > clock.now_epoch + ${writeAllowanceSeconds}
          OR next_run_at > clock.now_epoch + CASE
            WHEN job_kind = 'catchup' THEN ${grace}
            WHEN job_kind IN ('manual', 'initial-backfill', 'backfill') THEN greatest(interval_seconds, 1) + ${grace}
            ELSE greatest(interval_seconds, 3600) + ${grace}
          END
          OR lease_expires_at > clock.now_epoch + ${grace}
        )
      RETURNING id
    `);
    const ids: number[] = result.rows
      .map((row) => Number((row as { id?: number }).id))
      .filter((id) => Number.isFinite(id));
    const jobs: (HistoryJobRecord | undefined)[] = await Promise.all(ids.map((id) => this.getHistoryJob(id)));
    return jobs.filter((job): job is HistoryJobRecord => Boolean(job));
  }

  /**
   * Request cancellation of a job — the UI's "stop" button (a graceful Ctrl+C).
   * A queued job is canceled immediately; a running job is flipped to `canceling`
   * so the collector notices between pages, finishes the current page, and seals
   * it as `canceled` (via markHistoryJobCanceled). Already-finished jobs are left
   * untouched. Returns the (possibly unchanged) job, or undefined if not found.
   */
  async requestCancelHistoryJob(id: number, ownerUserId?: string): Promise<HistoryJobRecord | undefined> {
    await this.db.execute(sql`
      UPDATE history_jobs
      SET status = CASE
            WHEN status IN ('queued', 'paused') THEN 'canceled'
            WHEN status IN ('running', 'canceling') AND lease_owner IS NULL THEN 'canceled'
            WHEN status = 'running' THEN 'canceling'
            ELSE status
          END,
          completion_reason = CASE
            WHEN status IN ('queued', 'paused') OR (status IN ('running', 'canceling') AND lease_owner IS NULL)
            THEN 'operator'
            ELSE completion_reason
          END,
          finished_at = CASE
            WHEN status IN ('queued', 'paused') OR (status IN ('running', 'canceling') AND lease_owner IS NULL)
            THEN ${nowEpochSql}
            ELSE finished_at
          END,
          paused_at = CASE WHEN status = 'paused' THEN NULL ELSE paused_at END,
          updated_at = ${nowEpochSql}
      WHERE id = ${id}
        AND status IN ('queued', 'running', 'paused', 'canceling')
        AND (${ownerUserId ?? null}::text IS NULL OR EXISTS (
          SELECT 1 FROM accounts a
          WHERE a.account_id = history_jobs.account_id
            AND a.owner_user_id = ${ownerUserId ?? null}
        ))
    `);
    return this.getHistoryJob(id, ownerUserId);
  }

  /** Pause a queued/running job and fence any in-flight page result. */
  async pauseHistoryJob(id: number, ownerUserId?: string): Promise<HistoryJobRecord | undefined> {
    const [row]: { id: number }[] = await this.db
      .update(historyJobs)
      .set({
        status: 'paused',
        pausedAt: nowEpochSql,
        leaseOwner: null,
        leaseExpiresAt: null,
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          eq(historyJobs.id, id),
          inArray(historyJobs.status, ['queued', 'running']),
          ownerUserId
            ? inArray(
                historyJobs.accountId,
                this.db
                  .select({ accountId: accounts.accountId })
                  .from(accounts)
                  .where(eq(accounts.ownerUserId, ownerUserId)),
              )
            : undefined,
        ),
      )
      .returning({ id: historyJobs.id });
    return row ? this.getHistoryJob(id, ownerUserId) : undefined;
  }

  /** Resume a manually paused job without charging the paused wall time to its duration budget. */
  async resumeHistoryJob(id: number, ownerUserId?: string): Promise<HistoryJobRecord | undefined> {
    const result: QueryResult<Record<string, unknown>> = await this.db.execute(sql`
      UPDATE history_jobs
      SET status = 'queued',
          started_at = CASE
            WHEN started_at IS NOT NULL AND paused_at IS NOT NULL
            THEN started_at + greatest(0, ${nowEpochSql} - paused_at)
            ELSE started_at
          END,
          paused_at = NULL,
          next_run_at = ${nowEpochSql},
          lease_owner = NULL,
          lease_expires_at = NULL,
          updated_at = ${nowEpochSql}
      WHERE id = ${id} AND status = 'paused'
        AND (${ownerUserId ?? null}::text IS NULL OR EXISTS (
          SELECT 1 FROM accounts a
          WHERE a.account_id = history_jobs.account_id
            AND a.owner_user_id = ${ownerUserId ?? null}
        ))
      RETURNING id
    `);
    return result.rows.length > 0 ? this.getHistoryJob(id, ownerUserId) : undefined;
  }

  /** Clone a failed job from its last durable cursor, preserving the failed row as audit history. */
  async retryFailedHistoryJob(id: number, ownerUserId?: string): Promise<HistoryJobRecord | undefined> {
    const original: HistoryJobRecord | undefined = await this.getHistoryJob(id, ownerUserId);
    if (!original || original.status !== 'failed') return undefined;
    if (ownerUserId) {
      const inserted: QueryResult<Record<string, unknown>> = await this.db.execute(sql`
        INSERT INTO history_jobs (
          account_id, group_id, status, job_kind, request_count, requested_pages,
          interval_seconds, duration_seconds, fetched_count, saved_count, exhausted,
          cursor_mid, target_mid, session_id, payload_json, error,
          lease_owner, lease_expires_at, next_run_at, attempts, pages_done,
          completion_reason, paused_at, retry_of_job_id,
          created_at, started_at, finished_at, updated_at
        )
        SELECT
          original.account_id, original.group_id, 'queued', original.job_kind,
          original.request_count, original.requested_pages,
          original.interval_seconds, original.duration_seconds,
          original.fetched_count, original.saved_count, 0,
          original.cursor_mid, original.target_mid, original.session_id, original.payload_json, NULL,
          NULL, NULL, ${nowEpochSql}, 0, original.pages_done,
          NULL, NULL, original.id,
          ${nowEpochSql}, NULL, NULL, ${nowEpochSql}
        FROM history_jobs original
        INNER JOIN accounts a ON a.account_id = original.account_id
        WHERE original.id = ${id}
          AND original.status = 'failed'
          AND a.owner_user_id = ${ownerUserId}
        ON CONFLICT DO NOTHING
        RETURNING id
      `);
      const insertedId: number | undefined = inserted.rows[0]
        ? Number((inserted.rows[0] as { id: unknown }).id)
        : undefined;
      return insertedId == null ? undefined : this.getHistoryJob(insertedId, ownerUserId);
    }
    const [inserted]: { id: number }[] = await this.db
      .insert(historyJobs)
      .values({
        accountId: original.accountId,
        groupId: original.groupId,
        status: 'queued',
        jobKind: original.jobKind,
        requestCount: original.requestCount,
        requestedPages: original.requestedPages,
        intervalSeconds: original.intervalSeconds,
        durationSeconds: original.durationSeconds,
        fetchedCount: original.fetchedCount,
        savedCount: original.savedCount,
        exhausted: 0,
        cursorMid: original.cursorMid ?? null,
        targetMid: original.targetMid ?? null,
        sessionId: original.sessionId ?? null,
        payloadJson: original.payloadJson ?? null,
        error: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        nextRunAt: nowEpochSql,
        attempts: 0,
        pagesDone: original.pagesDone,
        completionReason: null,
        pausedAt: null,
        retryOfJobId: original.id,
        createdAt: nowEpochSql,
        startedAt: null,
        finishedAt: null,
        updatedAt: nowEpochSql,
      })
      .onConflictDoNothing()
      .returning({ id: historyJobs.id });
    return inserted ? this.getHistoryJob(Number(inserted.id)) : undefined;
  }

  /** Trigger a profile refresh now, accelerating the periodic successor when one exists. */
  async requestProfileSyncJob(accountId: string, groupId: string): Promise<HistoryJobRecord>;
  async requestProfileSyncJob(
    accountId: string,
    groupId: string,
    ownerUserId: string,
  ): Promise<HistoryJobRecord | undefined>;
  async requestProfileSyncJob(
    accountId: string,
    groupId: string,
    ownerUserId?: string,
  ): Promise<HistoryJobRecord | undefined> {
    const existing: HistoryJobRecord | undefined = await this.getActiveHistoryJobForKind(
      accountId,
      groupId,
      'profile-sync',
      ownerUserId,
    );
    if (!existing)
      return ownerUserId
        ? this.enqueueProfileSyncJob(accountId, groupId, { nextRunAt: 0 }, ownerUserId)
        : this.enqueueProfileSyncJob(accountId, groupId, { nextRunAt: 0 });
    if (existing.status === 'running' || existing.status === 'canceling') return existing;
    if (existing.status === 'paused') {
      const resumed: HistoryJobRecord | undefined = await this.resumeHistoryJob(existing.id, ownerUserId);
      if (resumed) return ownerUserId ? this.getHistoryJob(resumed.id, ownerUserId) : resumed;
    }
    await this.db
      .update(historyJobs)
      .set({ nextRunAt: nowEpochSql, updatedAt: nowEpochSql })
      .where(
        and(
          eq(historyJobs.id, existing.id),
          eq(historyJobs.status, 'queued'),
          ownerUserId
            ? inArray(
                historyJobs.accountId,
                this.db
                  .select({ accountId: accounts.accountId })
                  .from(accounts)
                  .where(eq(accounts.ownerUserId, ownerUserId)),
              )
            : undefined,
        ),
      );
    return this.getHistoryJob(existing.id, ownerUserId);
  }

  /** Lightweight status read the collector polls between pages to detect a stop. */
  async getHistoryJobStatus(id: number): Promise<HistoryJobStatus | undefined> {
    const rows: { status: string }[] = await this.db
      .select({ status: historyJobs.status })
      .from(historyJobs)
      .where(eq(historyJobs.id, id))
      .limit(1);
    return rows[0]?.status as HistoryJobStatus | undefined;
  }

  /** Seal a canceled job with its partial progress, preserving the `canceled` status. */
  async markHistoryJobCanceled(
    id: number,
    patch: { fetchedCount: number; savedCount: number; cursorMid?: string },
    fence: HistoryJobFence,
  ): Promise<HistoryJobRecord | undefined> {
    const result: { id: number }[] = await this.db
      .update(historyJobs)
      .set({
        status: 'canceled',
        fetchedCount: patch.fetchedCount,
        savedCount: patch.savedCount,
        // Preserve the last durable cursor when cancellation is sealed without
        // a new cursor value.
        ...(patch.cursorMid !== undefined ? { cursorMid: patch.cursorMid } : {}),
        completionReason: 'operator',
        leaseOwner: null,
        leaseExpiresAt: null,
        finishedAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .where(this.historyJobFenceCondition(id, fence, ['canceling']))
      .returning({ id: historyJobs.id });
    if (result.length === 0) return undefined;
    return this.getHistoryJob(id);
  }

  async getHistoryJob(id: number, ownerUserId?: string): Promise<HistoryJobRecord | undefined> {
    if (!ownerUserId) {
      const rows: (typeof historyJobs.$inferSelect)[] = await this.db
        .select()
        .from(historyJobs)
        .where(eq(historyJobs.id, id))
        .limit(1);
      return mapHistoryJobRow(rows[0] as unknown as Record<string, unknown> | undefined);
    }
    const rows: { job: typeof historyJobs.$inferSelect }[] = await this.db
      .select({ job: historyJobs })
      .from(historyJobs)
      .innerJoin(accounts, eq(accounts.accountId, historyJobs.accountId))
      .where(and(eq(historyJobs.id, id), eq(accounts.ownerUserId, ownerUserId)))
      .limit(1);
    return mapHistoryJobRow(rows[0]?.job as unknown as Record<string, unknown> | undefined);
  }

  async listRecentHistoryJobs(sinceUpdatedAt?: number): Promise<HistoryJobRecord[]> {
    const rows: (typeof historyJobs.$inferSelect)[] = await this.db
      .select()
      .from(historyJobs)
      .where(gt(historyJobs.updatedAt, sinceUpdatedAt ?? 0))
      .orderBy(asc(historyJobs.updatedAt), asc(historyJobs.id))
      .execute();
    return rows
      .map((row) => mapHistoryJobRow(row as unknown as Record<string, unknown>))
      .filter((row): row is HistoryJobRecord => Boolean(row));
  }

  async getHistoryJobAggregates(
    now = Math.floor(Date.now() / 1000),
    ownerUserId?: string,
    accountIds?: string[],
  ): Promise<
    Array<{
      accountId: string;
      queueDepth: number;
      oldestDueAt: number | null;
      failedJobs24h: number;
    }>
  > {
    if (accountIds?.length === 0) return [];
    const since: number = now - 24 * 60 * 60;
    const result: QueryResult<Record<string, unknown>> = await this.db.execute(sql`
      SELECT
        j.account_id AS "accountId",
        count(*) FILTER (WHERE j.status IN ('queued', 'running', 'paused', 'canceling')) AS "queueDepth",
        min(j.next_run_at) FILTER (WHERE j.status IN ('queued', 'running', 'canceling')) AS "oldestDueAt",
        count(*) FILTER (
          WHERE j.status = 'failed'
            AND coalesce(j.finished_at, j.updated_at, 0) >= ${since}
        ) AS "failedJobs24h"
      FROM history_jobs j
      INNER JOIN accounts a ON a.account_id = j.account_id
      WHERE (${ownerUserId ?? null}::text IS NULL OR a.owner_user_id = ${ownerUserId ?? null})
        AND ${accountIds ? inArray(sql`j.account_id`, accountIds) : sql`true`}
        AND (j.status IN ('queued', 'running', 'paused', 'canceling')
          OR (j.status = 'failed' AND coalesce(j.finished_at, j.updated_at, 0) >= ${since}))
      GROUP BY j.account_id
    `);
    return result.rows.map((row) => ({
      accountId: String((row as { accountId?: unknown }).accountId),
      queueDepth: Number((row as { queueDepth?: unknown }).queueDepth || 0),
      oldestDueAt:
        (row as { oldestDueAt?: unknown }).oldestDueAt == null
          ? null
          : Number((row as { oldestDueAt?: unknown }).oldestDueAt),
      failedJobs24h: Number((row as { failedJobs24h?: unknown }).failedJobs24h || 0),
    }));
  }

  async updateHistoryJobProgress(
    id: number,
    patch: { fetchedCount: number; savedCount: number; cursorMid?: string },
    fence: HistoryJobFence,
  ): Promise<boolean> {
    const result: { id: number }[] = await this.db
      .update(historyJobs)
      .set({
        fetchedCount: patch.fetchedCount,
        savedCount: patch.savedCount,
        ...(patch.cursorMid !== undefined ? { cursorMid: patch.cursorMid } : {}),
        updatedAt: nowEpochSql,
      })
      .where(this.historyJobFenceCondition(id, fence, ['running', 'canceling']))
      .returning({ id: historyJobs.id });
    return result.length > 0;
  }

  /** External list: one bounded query, no count, payloads, raw errors or worker credentials. */
  async listHistoryJobsPage(opts: {
    accountId?: string;
    groupId?: string;
    jobKind?: string;
    status?: string;
    limit: number;
    offset?: number;
    ownerUserId: string;
  }): Promise<HistoryJobRecord[]> {
    const {
      payloadJson,
      error,
      leaseOwner,
      leaseExpiresAt,
      claimGeneration,
      ...columns
    }: ReturnType<typeof getTableColumns<typeof historyJobs>> = getTableColumns(historyJobs);
    const rows: Pick<typeof historyJobs.$inferSelect, keyof typeof columns>[] = await this.db
      .select(columns)
      .from(historyJobs)
      .innerJoin(accounts, eq(accounts.accountId, historyJobs.accountId))
      .where(
        and(
          eq(accounts.ownerUserId, opts.ownerUserId),
          opts.accountId ? eq(historyJobs.accountId, opts.accountId) : undefined,
          opts.groupId ? eq(historyJobs.groupId, opts.groupId) : undefined,
          opts.jobKind ? eq(historyJobs.jobKind, opts.jobKind) : undefined,
          opts.status && opts.status !== 'all'
            ? eq(historyJobs.status, opts.status as HistoryJobStatus)
            : undefined,
        ),
      )
      .orderBy(desc(historyJobs.createdAt), desc(historyJobs.id))
      .limit(Math.max(1, Math.min(opts.limit, 101)))
      .offset(Math.max(0, opts.offset ?? 0));
    return rows
      .map((row) => mapHistoryJobRow(row as unknown as Record<string, unknown>))
      .filter((row): row is HistoryJobRecord => row !== null && row !== undefined);
  }

  async listHistoryJobsAdmin(opts: {
    accountId?: string;
    groupId?: string;
    jobKind?: string;
    status?: string;
    limit?: number;
    offset?: number;
    ownerUserId?: string;
  }): Promise<{
    jobs: Array<HistoryJobRecord & { groupName?: string; accountLabel?: string }>;
    total: number;
  }> {
    const lim: number = Math.min(opts.limit ?? 50, 200);
    const off: number = opts.offset ?? 0;
    const conditions: SQL[] = [];
    if (opts.groupId) conditions.push(eq(historyJobs.groupId, opts.groupId));
    if (opts.jobKind) conditions.push(eq(historyJobs.jobKind, opts.jobKind));
    if (opts.accountId) conditions.push(eq(historyJobs.accountId, opts.accountId));
    if (opts.ownerUserId) conditions.push(eq(accounts.ownerUserId, opts.ownerUserId));
    if (opts.status && opts.status !== 'all')
      conditions.push(eq(historyJobs.status, opts.status as HistoryJobStatus));
    const where: SQL<unknown> | undefined = conditions.length ? and(...conditions) : undefined;

    const cnt: SQL<number> = sql<number>`count(*)`;
    const totalRow: { cnt: number }[] = await this.db
      .select({ cnt })
      .from(historyJobs)
      .innerJoin(accounts, eq(accounts.accountId, historyJobs.accountId))
      .where(where)
      .limit(1);
    const total: number = Number(totalRow[0]?.cnt ?? 0);

    const rows: (typeof historyJobs.$inferSelect & {
      groupName: string | null;
      accountLabel: string | null;
    })[] = await this.db
      .select({
        id: historyJobs.id,
        accountId: historyJobs.accountId,
        groupId: historyJobs.groupId,
        status: historyJobs.status,
        jobKind: historyJobs.jobKind,
        requestCount: historyJobs.requestCount,
        requestedPages: historyJobs.requestedPages,
        intervalSeconds: historyJobs.intervalSeconds,
        durationSeconds: historyJobs.durationSeconds,
        fetchedCount: historyJobs.fetchedCount,
        savedCount: historyJobs.savedCount,
        exhausted: historyJobs.exhausted,
        cursorMid: historyJobs.cursorMid,
        targetMid: historyJobs.targetMid,
        sessionId: historyJobs.sessionId,
        payloadJson: historyJobs.payloadJson,
        error: historyJobs.error,
        leaseOwner: historyJobs.leaseOwner,
        leaseExpiresAt: historyJobs.leaseExpiresAt,
        claimGeneration: historyJobs.claimGeneration,
        nextRunAt: historyJobs.nextRunAt,
        attempts: historyJobs.attempts,
        pagesDone: historyJobs.pagesDone,
        completionReason: historyJobs.completionReason,
        pausedAt: historyJobs.pausedAt,
        retryOfJobId: historyJobs.retryOfJobId,
        createdAt: historyJobs.createdAt,
        startedAt: historyJobs.startedAt,
        finishedAt: historyJobs.finishedAt,
        updatedAt: historyJobs.updatedAt,
        groupName: groups.name,
        accountLabel: sql<
          string | null
        >`coalesce(${accounts.screenName}, ${accounts.label}, ${historyJobs.accountId})`,
      })
      .from(historyJobs)
      .leftJoin(
        groups,
        and(eq(groups.accountId, historyJobs.accountId), eq(groups.groupId, historyJobs.groupId)),
      )
      .leftJoin(accounts, eq(accounts.accountId, historyJobs.accountId))
      .where(where)
      .orderBy(desc(historyJobs.createdAt), desc(historyJobs.id))
      .limit(lim)
      .offset(off)
      .execute();

    const jobs: (HistoryJobRecord & { groupName?: string; accountLabel?: string })[] = rows
      .map((row) => {
        const base: HistoryJobRecord | undefined = mapHistoryJobRow(
          row as unknown as Record<string, unknown>,
        );
        if (!base) return null;
        return {
          ...base,
          groupName: (row as { groupName?: string | null }).groupName ?? undefined,
          accountLabel: (row as { accountLabel?: string | null }).accountLabel ?? undefined,
        };
      })
      .filter((j): j is NonNullable<typeof j> => j !== null);
    return { jobs, total };
  }
}
