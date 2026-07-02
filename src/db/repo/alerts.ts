import { and, eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { alertEvents } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';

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
  // and inserting its alert_event. It must NOT resurrect alerts for historical
  // backfill/catch-up messages that were deliberately persisted index-only (P0-5)
  // — otherwise the compensating scan re-injects exactly what the collector
  // skipped. We bound it to recently *sent* messages: a realtime message that
  // lost its alert to a crash has a message_time within seconds/minutes of now,
  // whereas backfilled history has an old message_time and is excluded.
  //
  // NOTE: this is a recency heuristic. The fully correct fix is a durable
  // per-message "alert_eligible" (ingestion source) column set at persist time,
  // so this scan can filter on policy rather than time. See CRAWLER_ARCHITECTURE_REVIEW.md.
  async backfillAlertEventsFromMessages(
    limit: number,
    maxAgeSeconds = Number(process.env.ALERT_BACKFILL_MAX_AGE_SEC || 900),
  ): Promise<number> {
    const cutoff = Math.floor(Date.now() / 1000) - Math.max(0, maxAgeSeconds);
    const result = await this.pool.query(
      `
        INSERT INTO alert_events (
          account_id, group_id, message_id, source, payload_json,
          status, created_at
        )
        SELECT
          m.account_id, m.group_id, m.message_id,
          'weibo-collector',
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
          AND coalesce(m.is_deleted, 0) = 0
          AND m.message_time IS NOT NULL
          AND m.message_time >= $2
        ORDER BY m.inserted_at
        LIMIT $1
        ON CONFLICT DO NOTHING
      `,
      [limit, cutoff],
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
