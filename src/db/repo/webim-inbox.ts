import { and, eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type * as schema from '../schema.js';
import { isRecord } from '../../utils/helpers.js';
import { isMessageId } from '../../utils/message-id.js';
import { webimInbox, WEBIM_MAX_ATTEMPTS } from '../schema.js';

type InboxEvent = {
  id: string;
  groupId: string;
  payload: Record<string, unknown>;
  attempts: number;
  targetMisses: number;
};

/** One leased account consumes this inbox. Commit the idempotent ingestion
 * before acknowledging the row; a crash in between safely replays it. */
export class WebImInboxRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async stage(accountId: string, events: Record<string, unknown>[]): Promise<number> {
    // Store serialized JSON as text: escaped control characters in a message
    // are valid wire data even when the application cannot ingest them as JSONB.
    const packet = events.flatMap((event) => {
      if (!isRecord(event.info) || !isMessageId(event.info.gid)) return [];
      const payload = JSON.stringify(event, (_key, v) =>
        isRecord(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      );
      return [{ gid: String(event.info.gid), payload }];
    });
    if (!packet.length) return 0;
    const result = await this.db.execute(sql`
      INSERT INTO webim_inbox (account_id,group_id,digest,payload)
      SELECT g.account_id,g.group_id,encode(sha256(convert_to(e.payload,'UTF8')),'hex'),e.payload
      FROM jsonb_to_recordset(${JSON.stringify(packet)}::jsonb) AS e(gid text,payload text)
      JOIN groups g ON g.account_id=${accountId} AND g.group_id=e.gid AND g.tracked=1
      ON CONFLICT (account_id,group_id,digest) DO NOTHING`);
    return result.rowCount ?? 0;
  }

  async next(accountId: string): Promise<InboxEvent | undefined> {
    // One leased consumer per account. Persist each group's last turn so a
    // restart cannot reset either group rotation or the fresh/retry alternation.
    // Only index heads participate in arbitration; load the winning payload once.
    const result = await this.db.execute<Omit<InboxEvent, 'payload'> & { payload: string }>(sql`
      WITH choice AS MATERIALIZED (
        SELECT g.account_id,g.group_id,head.id,head.retry
        FROM groups g CROSS JOIN LATERAL (
          SELECT i.id,lane.retry FROM (VALUES (NOT g.webim_served_retry),(g.webim_served_retry)) AS lane(retry)
          CROSS JOIN LATERAL (
            SELECT id FROM webim_inbox
            WHERE account_id=g.account_id AND group_id=g.group_id AND (attempts>0 OR target_misses>0)=lane.retry
              AND attempts < ${sql.raw(String(WEBIM_MAX_ATTEMPTS))}
              AND next_at<=floor(extract(epoch from statement_timestamp()))::int
            ORDER BY next_at,id LIMIT 1
          ) i ORDER BY lane.retry=g.webim_served_retry LIMIT 1
        ) head
        WHERE g.account_id=${accountId} AND g.tracked=1
        ORDER BY g.webim_served_at NULLS FIRST,g.group_id LIMIT 1
      ), served AS (
        UPDATE groups g SET webim_served_at=clock_timestamp(),webim_served_retry=c.retry
        FROM choice c WHERE g.account_id=c.account_id AND g.group_id=c.group_id RETURNING c.id
      )
      SELECT i.id::text,i.group_id AS "groupId",i.payload,i.attempts,i.target_misses AS "targetMisses"
      FROM served JOIN webim_inbox i ON i.id=served.id`);
    const row = result.rows[0];
    return row ? { ...row, payload: JSON.parse(row.payload) as Record<string, unknown> } : undefined;
  }

  async acknowledge(accountId: string, id: string): Promise<void> {
    await this.db
      .delete(webimInbox)
      .where(and(eq(webimInbox.accountId, accountId), eq(webimInbox.id, BigInt(id))));
  }
  async defer(
    accountId: string,
    id: string,
    attempts: number,
    targetMissing = false,
    targetMisses = 0,
  ): Promise<boolean> {
    // A valid but not-yet-visible original interrupts a run of exceptions.
    // Conversely, a timeout neither consumes nor erases the visibility budget.
    const failures = targetMissing ? 0 : Math.min(WEBIM_MAX_ATTEMPTS, attempts + 1);
    const misses = targetMissing ? Math.min(11, targetMisses + 1) : targetMisses;
    const seconds = Math.min(3600, 2 ** ((targetMissing ? misses : failures) - 1));
    const applied = await this.db
      .update(webimInbox)
      .set({
        attempts: failures,
        targetMisses: misses,
        nextAt: sql`ceil(extract(epoch from clock_timestamp())+${seconds})::int`,
      })
      .where(
        and(
          eq(webimInbox.accountId, accountId),
          eq(webimInbox.id, BigInt(id)),
          eq(webimInbox.attempts, attempts),
          eq(webimInbox.targetMisses, targetMisses),
        ),
      )
      .returning({ id: webimInbox.id });
    return applied.length > 0 && failures >= WEBIM_MAX_ATTEMPTS;
  }
}
