import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool, PoolClient } from 'pg';
import type { ChatDatabase } from './index.js';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';
import { createTestDatabase } from './testing.js';

interface QueryPool {
  query(
    query: string | { text: string },
    values?: unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
}

interface PlanNode {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}

function planNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(planNodes)];
}

async function assertBoundedExtremum(
  db: ChatDatabase,
  read: () => Promise<string | undefined>,
  expected: string,
) {
  const pool: QueryPool = (db as unknown as { pool: QueryPool }).pool;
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
  try {
    assert.equal(await read(), expected);
  } finally {
    pool.query = original;
  }
  assert.ok(captured);
  const result: Awaited<ReturnType<typeof pool.query>> = await pool.query(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${captured.text}`,
    captured.values,
  );
  const plan: PlanNode = (result.rows[0]['QUERY PLAN'] as Array<{ Plan: PlanNode }>)[0].Plan;
  const inspected: number = planNodes(plan)
    .filter((node) => node['Relation Name'] === 'messages')
    .reduce(
      (total, node) =>
        total + (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'],
      0,
    );
  assert.ok(inspected <= 2, `Message-ID extremum inspected ${inspected} rows`);
}

test('message ID extrema read bounded rows and account counts do not wait on message history', async () => {
  const db: ChatDatabase = await createTestDatabase({ poolMax: 2 });
  const pool: Pool = (db as unknown as { pool: Pool }).pool;
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'perf',
      profileDir: '/tmp/query-performance',
    });
    await db.groups.upsertGroup('perf', 'g', 'Performance');
    // Bulk fixtures omit write-side work; seed its exact maintained count below.
    await pool.query('ALTER TABLE messages DISABLE TRIGGER USER');
    await pool.query(`INSERT INTO messages
      (account_id, group_id, message_id, message_time, content, raw_json, inserted_at, updated_at)
      SELECT 'perf', 'g', (value * 1000000::bigint)::text, 20001 - value,
        'archived message', '{}'::jsonb, 1, 1 FROM generate_series(1, 20000) AS value`);
    await pool.query('ALTER TABLE messages ENABLE TRIGGER USER');
    await pool.query(
      "INSERT INTO group_message_counts (account_id, group_id, message_count) VALUES ('perf', 'g', 20000)",
    );
    const longId: string = '9'.repeat(45);
    for (const messageId of ['0001', '1', longId, 'text-id']) {
      await db.messages.upsertMessage({ accountId: 'perf', groupId: 'g', messageId, rawJson: {} });
    }
    await pool.query("UPDATE messages SET is_deleted = 1 WHERE message_id = 'text-id'");
    await pool.query('ANALYZE messages');
    await assertBoundedExtremum(db, () => db.messages.newestMessageId('perf', 'g'), longId);
    await assertBoundedExtremum(db, () => db.messages.oldestMessageId('perf', 'g'), '0001');

    await db.messages.restoreDeletedMessages({ accountId: 'perf', groupId: 'g' }, BOOTSTRAP_OWNER_ID);
    await assertBoundedExtremum(db, () => db.messages.newestMessageId('perf', 'g'), 'text-id');

    const blocker: PoolClient = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE messages IN ACCESS EXCLUSIVE MODE');
      await pool.query("SET statement_timeout = '2s'");
      assert.equal(
        (await db.accounts.listAccounts({ ownerUserId: BOOTSTRAP_OWNER_ID }))[0].messageCount,
        20004,
      );
      assert.equal(
        (await db.accounts.listAccountsPage({ ownerUserId: BOOTSTRAP_OWNER_ID, limit: 1 })).accounts[0]
          .messageCount,
        20004,
      );
      assert.equal((await db.messages.getAdminStats(BOOTSTRAP_OWNER_ID)).totalMessages, 20004);
      assert.equal((await db.messages.getAdminStats('missing-owner')).totalMessages, 0);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  } finally {
    await db.close();
  }
});
