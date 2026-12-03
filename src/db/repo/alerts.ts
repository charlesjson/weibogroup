import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { alertEvents } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';

export class AlertRepo {
  private backfillCursor: [string, string, string] | undefined;
  constructor(
    private db: NodePgDatabase<typeof schema>,
    private pool: Pool,
  ) {}

  async insertAlertEvent(event: {
    accountId: string;
    groupId: string;
    messageId: string;
    source: string;
    payloadJson: string;
  }): Promise<void> {
    await this.db
      .insert(alertEvents)
      .values({
        accountId: event.accountId,
        groupId: event.groupId,
        messageId: event.messageId,
        source: event.source,
        payloadJson: event.payloadJson,
        status: 'pending',
        createdAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: [alertEvents.accountId, alertEvents.groupId, alertEvents.messageId],
        // 0085 fences a legacy notice already claimed or processed by a matcher.
        // Reuse that event ID when the real author and body finally arrive.
        set: {
          source: event.source,
          payloadJson: event.payloadJson,
          status: 'pending',
          claimedAt: null,
          processedAt: null,
          error: null,
        },
        setWhere: sql`${alertEvents.status}='awaiting-original' and exists(select 1 from messages m
            where (m.account_id,m.group_id,m.message_id)=(excluded.account_id,excluded.group_id,excluded.message_id)
              and m.is_deleted=0 and m.recall_placeholder=0 and m.alert_eligible=1)`,
      })
      .execute();
  }

  // Scan a bounded input page in primary-key order BEFORE testing for missing
  // outbox rows. LIMIT after the anti-join scans the whole archive when nothing
  // is missing. Wrap the cursor so old eligibility upgrades and late commits
  // are eventually revisited. A restart safely repeats work (outbox is unique).
  async backfillAlertEventsFromMessages(limit: number): Promise<number> {
    const pageSize: number = Math.max(1, Math.min(2000, Math.floor(limit)));
    const result = await this.pool.query<{
      inserted_count: number;
      scanned_count: number;
      cursor: [string, string, string] | null;
    }>(
      `
      WITH candidates AS MATERIALIZED (
        SELECT account_id, group_id, message_id, alert_eligible, is_deleted
        FROM messages
        WHERE ($1::text IS NULL OR (account_id, group_id, message_id) > ($1, $2, $3))
        ORDER BY account_id, group_id, message_id
        LIMIT $4
      ), missing AS MATERIALIZED (
        SELECT c.account_id, c.group_id, c.message_id FROM candidates c
        LEFT JOIN LATERAL (
          SELECT id FROM alert_events ae
          WHERE ae.account_id = c.account_id AND ae.group_id = c.group_id AND ae.message_id = c.message_id
          LIMIT 1
        ) ae ON true
        WHERE c.alert_eligible = 1 AND c.is_deleted = 0 AND ae.id IS NULL
      ), inserted AS (
        INSERT INTO alert_events (account_id, group_id, message_id, source, payload_json, status, created_at)
        SELECT m.account_id, m.group_id, m.message_id, m.source,
          json_build_object(
            'content', m.content, 'senderUid', m.sender_uid,
            'senderName', coalesce(m.sender_name, u.screen_name),
            'messageTime', m.message_time, 'groupName', g.name
          )::text, 'pending', m.inserted_at
        FROM missing c
        JOIN LATERAL (
          SELECT * FROM messages m WHERE m.account_id = c.account_id
            AND m.group_id = c.group_id AND m.message_id = c.message_id LIMIT 1
        ) m ON true
        LEFT JOIN groups g ON g.account_id = m.account_id AND g.group_id = m.group_id
        LEFT JOIN users u ON u.account_id = m.account_id AND u.uid = m.sender_uid
        ON CONFLICT DO NOTHING
        RETURNING 1
      )
      SELECT (SELECT count(*)::int FROM inserted) AS inserted_count,
        (SELECT count(*)::int FROM candidates) AS scanned_count,
        (SELECT json_build_array(account_id, group_id, message_id) FROM candidates
          ORDER BY account_id DESC, group_id DESC, message_id DESC LIMIT 1) AS cursor
    `,
      [...(this.backfillCursor ?? [null, null, null]), pageSize],
    );
    const page: (typeof result.rows)[number] = result.rows[0];
    this.backfillCursor = page.scanned_count === pageSize ? (page.cursor ?? undefined) : undefined;
    return page.inserted_count;
  }

  async claimPendingAlertEvents(limit: number): Promise<
    Array<{
      id: number;
      accountId: string;
      groupId: string;
      messageId: string;
      source: string;
      payloadJson: string;
    }>
  > {
    const staleEpoch: SQL<unknown> = sql`${nowEpochSql} - 300`;
    return this.db
      .update(alertEvents)
      .set({ status: 'processing', claimedAt: nowEpochSql })
      .where(
        sql`id IN (
          SELECT id FROM ${alertEvents}
          WHERE status = 'pending'
             OR (status = 'processing' AND claimed_at IS NOT NULL AND claimed_at <= ${staleEpoch})
          ORDER BY id
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )`,
      )
      .returning({
        id: alertEvents.id,
        accountId: alertEvents.accountId,
        groupId: alertEvents.groupId,
        messageId: alertEvents.messageId,
        source: alertEvents.source,
        payloadJson: alertEvents.payloadJson,
      })
      .execute();
  }

  async listRecentAlertEvents(limit: number): Promise<
    Array<{
      id: number;
      accountId: string;
      groupId: string;
      messageId: string;
      source: string;
      payloadJson: string;
    }>
  > {
    return this.db
      .select({
        id: alertEvents.id,
        accountId: alertEvents.accountId,
        groupId: alertEvents.groupId,
        messageId: alertEvents.messageId,
        source: alertEvents.source,
        payloadJson: alertEvents.payloadJson,
      })
      .from(alertEvents)
      .orderBy(sql`${alertEvents.createdAt} desc`, sql`${alertEvents.id} desc`)
      .limit(limit)
      .execute();
  }

  async markAlertEventDone(id: number): Promise<void> {
    await this.db
      .update(alertEvents)
      .set({ status: 'done', processedAt: nowEpochSql })
      .where(eq(alertEvents.id, id))
      .execute();
  }

  async markAlertEventDead(id: number, error: string): Promise<void> {
    await this.db
      .update(alertEvents)
      .set({ status: 'dead', processedAt: nowEpochSql, error })
      .where(eq(alertEvents.id, id))
      .execute();
  }
}
