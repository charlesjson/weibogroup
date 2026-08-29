import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';
import { createTestDatabase } from './testing.js';
import type { ChatDatabase } from './index.js';

interface QueryPool {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

function rawPool(db: ChatDatabase): QueryPool {
  return (db as unknown as { pool: QueryPool }).pool;
}

test('a missing lexical term stays bounded on a large group', async () => {
  const db = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'large-account',
      profileDir: '/tmp/large-account',
    });
    await db.groups.upsertGroup('large-account', 'large-group', 'Large group');

    const pool = rawPool(db);
    await pool.query(`
      INSERT INTO users (account_id, uid, screen_name, raw_json, updated_at)
      SELECT
        'large-account',
        'user-' || value,
        'User ' || value,
        '{}'::jsonb,
        1
      FROM generate_series(1, 1000) AS value
    `);
    await pool.query(`
      INSERT INTO messages (
        account_id, group_id, message_id, message_time,
        sender_uid, sender_name, content, raw_json, inserted_at, updated_at
      )
      SELECT
        'large-account',
        'large-group',
        value::text,
        value,
        'user-' || ((value % 1000) + 1),
        'User ' || ((value % 1000) + 1),
        'ordinary archived message ' || value,
        '{}'::jsonb,
        1,
        1
      FROM generate_series(1, 50000) AS value
    `);
    await pool.query('ANALYZE messages');
    await pool.query('ANALYZE users');
    await pool.query("SET statement_timeout = '1500ms'");

    const page = await db.messages.listMessagesPage({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'large-account',
      groupId: 'large-group',
      search: '辅酶',
      order: 'desc',
      limit: 1,
    });

    assert.deepEqual(page.messages, []);
    assert.equal(page.nextCursor, undefined);
  } finally {
    await db.close();
  }
});
