import { and, eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { alertEvents } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';

interface SqlCommandRow {
  [column: string]: string | number | boolean | Buffer | null | undefined;
}

export class AlertRepo {
  constructor(
    private db: NodePgDatabase<typeof schema>,
    private pool: Pool,
  ) {}

  async insertAlertEvent(event: {
    accountId: string; groupId: string; messageId: string;
    source: string; payloadJson: string;
  }): Promise<void> {
    await this.db
      .insert(alertEvents)
      .values({
        accountId: event.accountId, groupId: event.groupId,
        messageId: event.messageId, source: event.source,
        payloadJson: event.payloadJson, status: 'pending',
        createdAt: nowEpochSql,
      })
      .onConflictDoNothing()
      .execute();
  }

  // Crash-recovery net for the non-transactional gap between persisting a message
  // and inserting its alert_event. Eligibility is durable policy set at persist
  // time (messages.alert_eligible, F-A): only rows the realtime/latest pipeline
  // saved can ever be recovered here, so re-crawled history can never be
  // re-injected — no wall-clock heuristic needed. The partial index
  // idx_messages_alert_eligible keeps this scan cheap.
  //
  // The json_build_object below is the SQL mirror of
  // notify/alert-payload.ts#buildAlertEventPayload — same keys, same meaning;
  // alert-payload.test.ts asserts the two stay identical.
  async backfillAlertEventsFromMessages(limit: number): Promise<number> {
    const result = await this.pool.query<SqlCommandRow>(
      `
        INSERT INTO alert_events (
          account_id, group_id, message_id, source, payload_json,
          status, created_at
        )
        SELECT
          m.account_id, m.group_id, m.message_id,
          m.source,
          json_build_object(
            'content', m.content,
            'senderUid', m.sender_uid,
            'senderName', coalesce(m.sender_name, u.screen_name),
            'messageTime', m.message_time,
            'groupName', g.name
          )::text,
          'pending', m.inserted_at
        FROM messages m
        LEFT JOIN alert_events ae
          ON ae.account_id = m.account_id
         AND ae.group_id = m.group_id
         AND ae.message_id = m.message_id
        LEFT JOIN groups g
          ON g.account_id = m.account_id
         AND g.group_id = m.group_id
        LEFT JOIN users u
          ON u.account_id = m.account_id
         AND u.uid = m.sender_uid
        WHERE ae.id IS NULL
          AND m.alert_eligible = 1
          AND coalesce(m.is_deleted, 0) = 0
        ORDER BY m.inserted_at
        LIMIT $1
        ON CONFLICT DO NOTHING
      `,
      [limit],
    );
    return result.rowCount ?? 0;
  }

  async claimPendingAlertEvents(limit: number): Promise<Array<{
    id: number; accountId: string; groupId: string; messageId: string;
    source: string; payloadJson: string;
  }>> {
    const staleEpoch = sql`${nowEpochSql} - 300`;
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
        id: alertEvents.id, accountId: alertEvents.accountId,
        groupId: alertEvents.groupId, messageId: alertEvents.messageId,
        source: alertEvents.source, payloadJson: alertEvents.payloadJson,
      })
      .execute();
  }

  async listRecentAlertEvents(limit: number): Promise<Array<{
    id: number; accountId: string; groupId: string; messageId: string;
    source: string; payloadJson: string;
  }>> {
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
