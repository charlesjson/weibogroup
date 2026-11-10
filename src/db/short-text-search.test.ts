import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';
import { createTestDatabase } from './testing.js';
import { buildWordCloudResult } from '../services/wordcloud.js';

interface PlanNode { 'Index Name'?: string; 'Relation Name'?: string; 'Actual Rows': number; 'Actual Loops': number; 'Rows Removed by Filter'?: number; Plans?: PlanNode[] }
const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

test('short Unicode literals use GIN candidate keys and retain literal wildcard/case semantics', async t => {
  const db = await createTestDatabase();
  const pool = (db as unknown as { pool: Pool }).pool;
  try {
    await db.accounts.upsertAccount({ ownerUserId: BOOTSTRAP_OWNER_ID, accountId: 'bigram', profileDir: '/tmp/bigram' });
    await db.groups.upsertGroup('bigram', 'g', 'Short text');
    const fn = await pool.query("SELECT weibogroup_text_bigrams('美股😊A') AS pairs, weibogroup_text_bigrams('a') AS singleton, weibogroup_text_bigrams('') AS empty");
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
    const original = pool.query.bind(pool);
    let captured: { text: string; values?: unknown[] } | undefined;
    pool.query = (async (query: string | { text: string }, values?: unknown[]) => {
      const text = typeof query === 'string' ? query : query.text;
      if (text.startsWith('select') && text.includes('weibogroup_text_bigrams')) captured = { text, values };
      return original(query, values);
    }) as typeof pool.query;
    const buckets = await db.keywords.getKeywordTimeSeries('美股', 'daily', 'bigram', 'g', 'Asia/Shanghai', BOOTSTRAP_OWNER_ID);
    pool.query = original;
    assert.equal(buckets.reduce((sum, row) => sum + row.count, 0), 4);
    assert.ok(captured);
    const result = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${captured.text}`, captured.values);
    const plan = result.rows[0]['QUERY PLAN'][0];
    const scans = nodes(plan.Plan);
    assert.ok(scans.some(node => node['Index Name'] === 'idx_messages_content_bigrams'));
    const inspected = scans.filter(node => node['Relation Name'] === 'messages').reduce((sum, node) =>
      sum + (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'], 0);
    assert.ok(inspected <= 8, `short literal inspected ${inspected} rows`);
    t.diagnostic(`Short literal: ${plan['Execution Time']} ms, ${inspected} heap rows`);
    for (const [messageId, content] of [['literal', 'literal%_value 😊好'], ['case', 'ai AI'], ['deleted', '美股']] as const) {
      await db.messages.upsertMessage({ accountId: 'bigram', groupId: 'g', messageId, messageTime: 1751328000, content, rawJson: {} });
    }
    await pool.query("UPDATE messages SET is_deleted=1 WHERE message_id='deleted'");
    for (const term of ['%_', '😊好', 'AI', 'ai']) {
      const count = await db.keywords.getKeywordTimeSeries(term, 'daily', 'bigram', 'g', 'UTC', BOOTSTRAP_OWNER_ID);
      assert.equal(count.reduce((sum, row) => sum + row.count, 0), 1, term);
    }
    assert.deepEqual(await db.keywords.getKeywordTimeSeries('美股', 'daily', 'bigram', 'g', 'UTC', 'missing-owner'), []);
  } finally { await db.close(); }
});

test('folded word-cloud samples retain duplicate weights, first occurrence order and the exact truncation boundary', async () => {
  const db = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({ ownerUserId: BOOTSTRAP_OWNER_ID, accountId: 'cloud-fold', profileDir: '/tmp/cloud-fold' });
    await db.groups.upsertGroup('cloud-fold', 'g', 'Fold');
    for (const [messageId, content] of [['1', 'alpha beta'], ['2', 'alpha beta'], ['3', 'gamma'], ['4', 'alpha beta']] as const) {
      await db.messages.upsertMessage({ accountId: 'cloud-fold', groupId: 'g', messageId, messageTime: Number(messageId), content, rawJson: {} });
    }
    const opts = { ownerUserId: BOOTSTRAP_OWNER_ID, accountId: 'cloud-fold', groupId: 'g', order: 'desc' as const, limit: 3 };
    const sample = await db.messages.wordCloudContentSample(opts);
    assert.deepEqual(sample, { contents: [{ content: 'alpha beta', count: 2 }, { content: 'gamma', count: 1 }], sampleSize: 3, truncated: true });
    const full = await db.messages.wordCloudContentSample({ ...opts, limit: 4 });
    assert.deepEqual(full.contents, [{ content: 'alpha beta', count: 3 }, { content: 'gamma', count: 1 }]);
    assert.equal(full.truncated, false);
    const hidden = await db.messages.wordCloudContentSample({ ...opts, ownerUserId: 'missing-owner' });
    assert.deepEqual(hidden, { contents: [], sampleSize: 0, truncated: false });
  } finally { await db.close(); }
});

test('word-cloud segmentation yields to concurrent requests between batches', async () => {
  const db = await createTestDatabase();
  try {
    let handled = false;
    db.messages.wordCloudContentSample = async () => {
      setImmediate(() => { handled = true; });
      return { contents: Array.from({ length: 64 }, (_, index) => ({ content: `alpha beta ${index}`, count: 1 })), sampleSize: 64, truncated: false };
    };
    const result = await buildWordCloudResult(db, { limit: 10 });
    assert.equal(result.sampleSize, 64);
    assert.equal(handled, true, 'other requests must run before all synchronous segmentation completes');
    assert.equal(result.words.find(word => word.text === 'alpha')?.count, 64);
  } finally { await db.close(); }
});
