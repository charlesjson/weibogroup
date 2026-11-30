import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool, QueryResult } from 'pg';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';
import { createTestDatabase } from './testing.js';

interface PlanNode {
  'Index Name'?: string;
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}
const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

test('short Unicode literals use GIN candidate keys and retain literal wildcard/case semantics', async (t) => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  const pool: Pool = (db as unknown as { pool: Pool }).pool;
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'bigram',
      profileDir: '/tmp/bigram',
    });
    await db.groups.upsertGroup('bigram', 'g', 'Short text');
    const fn: QueryResult = await pool.query(
      "SELECT weibogroup_text_bigrams('美股😊A') AS pairs, weibogroup_text_bigrams('a') AS singleton, weibogroup_text_bigrams('') AS empty",
    );
    assert.deepEqual(new Set(fn.rows[0].pairs), new Set(['美股', '股😊', '😊A']));
    assert.deepEqual(fn.rows[0].singleton, []);
    assert.deepEqual(fn.rows[0].empty, []);
    await pool.query('ALTER TABLE messages DISABLE TRIGGER USER');
    await pool.query(`INSERT INTO messages (account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at)
      SELECT 'bigram','g',value::text,1751328000,
        CASE WHEN value%5000=0 THEN '关注美股表现' ELSE 'ordinary archived message ' || value END,
        '{}'::jsonb,1,1 FROM generate_series(1,20000) value`);
    await pool.query('ALTER TABLE messages ENABLE TRIGGER USER');
    await pool.query('ANALYZE messages');
    const original: typeof pool.query = pool.query.bind(pool);
    let captured: { text: string; values?: unknown[] } | undefined;
    pool.query = (async (query: string | { text: string }, values?: unknown[]) => {
      const text: string = typeof query === 'string' ? query : query.text;
      if (text.startsWith('select') && text.includes('weibogroup_text_bigrams')) captured = { text, values };
      return original(query, values);
    }) as typeof pool.query;
    const buckets: Awaited<ReturnType<typeof db.keywords.getKeywordTimeSeries>> =
      await db.keywords.getKeywordTimeSeries(
        '美股',
        'daily',
        'bigram',
        'g',
        'Asia/Shanghai',
        BOOTSTRAP_OWNER_ID,
      );
    pool.query = original;
    assert.equal(
      buckets.reduce((sum, row) => sum + row.count, 0),
      4,
    );
    assert.ok(captured);
    const result: QueryResult = await pool.query(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${captured.text}`,
      captured.values,
    );
    const plan: { Plan: PlanNode; 'Execution Time': number } = result.rows[0]['QUERY PLAN'][0];
    const scans: PlanNode[] = nodes(plan.Plan);
    assert.ok(scans.some((node) => node['Index Name'] === 'idx_messages_content_bigrams'));
    const inspected: number = scans
      .filter((node) => node['Relation Name'] === 'messages')
      .reduce(
        (sum, node) =>
          sum + (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'],
        0,
      );
    assert.ok(inspected <= 8, `short literal inspected ${inspected} rows`);
    t.diagnostic(`Short literal: ${plan['Execution Time']} ms, ${inspected} heap rows`);
    for (const [messageId, content] of [
      ['literal', 'literal%_value 😊好'],
      ['case', 'ai AI'],
      ['deleted', '美股'],
    ] as const) {
      await db.messages.upsertMessage({
        accountId: 'bigram',
        groupId: 'g',
        messageId,
        messageTime: 1751328000,
        content,
        rawJson: {},
      });
    }
    await pool.query("UPDATE messages SET is_deleted=1 WHERE message_id='deleted'");
    for (const term of ['%_', '😊好', 'AI', 'ai']) {
      const count: Awaited<ReturnType<typeof db.keywords.getKeywordTimeSeries>> =
        await db.keywords.getKeywordTimeSeries(term, 'daily', 'bigram', 'g', 'UTC', BOOTSTRAP_OWNER_ID);
      assert.equal(
        count.reduce((sum, row) => sum + row.count, 0),
        1,
        term,
      );
    }
    assert.deepEqual(
      await db.keywords.getKeywordTimeSeries('美股', 'daily', 'bigram', 'g', 'UTC', 'missing-owner'),
      [],
    );
  } finally {
    await db.close();
  }
});
