import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestDatabase } from './testing.js';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';

interface Plan {
  [key: string]: unknown;
  Plans?: Plan[];
}
function nodes(p: Plan): Plan[] {
  return [p, ...(p.Plans ?? []).flatMap(nodes)];
}
interface QueryPool {
  query(
    query: string | { text: string },
    values?: unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
}

test('date-scoped sender rankings aggregate indexes before loading profile names', async (t) => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'stats-perf',
      profileDir: '/tmp/stats-perf',
    });
    await db.groups.upsertGroup('stats-perf', 'g', 'Stats performance');
    const pool: QueryPool = (db as unknown as { pool: QueryPool }).pool;
    await pool.query(`INSERT INTO users (account_id,uid,screen_name,raw_json,updated_at)
      SELECT 'stats-perf','u'||i,'Canonical '||i,'{}',1 FROM generate_series(0,9) i`);
    await pool.query('ALTER TABLE messages DISABLE TRIGGER USER');
    await pool.query(`INSERT INTO messages (account_id,group_id,message_id,message_time,
      sender_uid,sender_name,content,raw_json,inserted_at,updated_at)
      SELECT 'stats-perf','g',i::text,i,'u'||(i%10),'Stored name',
        repeat(md5(i::text),20),'{}',1,1 FROM generate_series(1,20000) i`);
    await pool.query('ALTER TABLE messages ENABLE TRIGGER USER');
    await pool.query('VACUUM ANALYZE messages');
    await pool.query('ANALYZE users');
    const original: (
      query: string | { text: string },
      values?: unknown[],
    ) => Promise<{ rows: Array<Record<string, unknown>> }> = pool.query.bind(pool);
    let captured: { text: string; values?: unknown[] } | undefined;
    pool.query = async (query, values) => {
      const text: string = typeof query === 'string' ? query : query.text;
      if (text.startsWith('select') && text.includes('from "messages"')) captured = { text, values };
      return original(query, values);
    };
    const page: Awaited<ReturnType<typeof db.messages.getUserMessageStats>> =
      await db.messages.getUserMessageStats('stats-perf', 'g', {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        fromTs: 1,
        toTs: 20000,
        limit: 3,
      });
    assert.deepEqual(
      page.map((r) => [r.uid, r.msgCount, r.screenName]),
      [
        ['u0', 2000, 'Canonical 0'],
        ['u1', 2000, 'Canonical 1'],
        ['u2', 2000, 'Canonical 2'],
      ],
    );
    assert.ok(captured);
    const result: Awaited<ReturnType<typeof original>> = await original(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${captured.text}`,
      captured.values,
    );
    const root: Plan = (result.rows[0]['QUERY PLAN'] as Array<{ Plan: Plan }>)[0].Plan;
    const heapReads: number = nodes(root)
      .filter((n) => n['Relation Name'] === 'messages')
      .reduce(
        (sum, n) =>
          sum +
          (n['Node Type'] === 'Index Only Scan'
            ? Number(n['Heap Fetches'] ?? 0)
            : Number(n['Actual Rows']) + Number(n['Rows Removed by Filter'] ?? 0)) *
            Number(n['Actual Loops']),
        0,
      );
    t.diagnostic(`Ranked page loaded ${heapReads} message heap rows`);
    assert.ok(heapReads < 100, `ranking loaded ${heapReads} archived message rows for three known profiles`);
  } finally {
    await db.close();
  }
});
