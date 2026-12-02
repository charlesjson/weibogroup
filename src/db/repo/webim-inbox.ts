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

  async next(accountId: string, previousGroup: string): Promise<InboxEvent | undefined> {
    // Round-robin across groups; within a group untouched rows precede retries.
    // Fetch only one payload, regardless of the number or size of failed events.
    const result = await this.db.execute<Omit<InboxEvent, 'payload'> & { payload: string }>(sql`
      SELECT h.id::text,h.group_id AS "groupId",h.payload,h.attempts
      FROM groups g CROSS JOIN LATERAL (
        SELECT i.id,i.group_id,i.payload,i.attempts FROM webim_inbox i
        WHERE i.account_id=g.account_id AND i.group_id=g.group_id AND i.attempts < ${sql.raw(String(WEBIM_MAX_ATTEMPTS))} AND i.next_at<=floor(extract(epoch from statement_timestamp()))::int
        ORDER BY i.next_at,i.id LIMIT 1
      ) h
      WHERE g.account_id=${accountId} AND g.tracked=1
      ORDER BY g.group_id<=${previousGroup},g.group_id LIMIT 1`);
    const row = result.rows[0];
    return row ? { ...row, payload: JSON.parse(row.payload) as Record<string, unknown> } : undefined;
  }

  async acknowledge(accountId: string, id: string): Promise<void> {
    await this.db
      .delete(webimInbox)
      .where(and(eq(webimInbox.accountId, accountId), eq(webimInbox.id, BigInt(id))));
  }
  async defer(accountId: string, id: string, attempts: number): Promise<boolean> {
    const n = Math.min(WEBIM_MAX_ATTEMPTS, attempts + 1);
    const seconds = Math.min(3600, 2 ** (n - 1));
    await this.db
      .update(webimInbox)
      .set({ attempts: n, nextAt: sql`ceil(extract(epoch from clock_timestamp())+${seconds})::int` })
      .where(
        and(
          eq(webimInbox.accountId, accountId),
          eq(webimInbox.id, BigInt(id)),
          eq(webimInbox.attempts, attempts),
        ),
      );
    return n >= WEBIM_MAX_ATTEMPTS;
  }
}
