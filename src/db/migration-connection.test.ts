import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool, type QueryResult } from 'pg';
import { ChatDatabase } from './index.js';
import { createTestDatabase, resolveTestDatabaseUrl } from './testing.js';

test('startup migration uses its locked connection when the pool has only one slot', async () => {
  const fixture: ChatDatabase = await createTestDatabase();
  const fixturePool: Pool = (fixture as unknown as { pool: Pool }).pool;
  const schema = (await fixturePool.query('SELECT current_schema() AS name')).rows[0].name as string;
  const pool: Pool = new Pool({
    connectionString: resolveTestDatabaseUrl(),
    max: 1,
    connectionTimeoutMillis: 500,
    options: `-c search_path=${schema},public`,
  });
  try {
    const opened: ChatDatabase = await ChatDatabase.open(pool);
    await opened.ping();
    assert.equal(pool.totalCount, 1);
    assert.equal(pool.idleCount, 1, 'the migration lock connection must be released');
    const locks: QueryResult = await pool.query(
      "SELECT count(*)::int AS count FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid()",
    );
    assert.equal(locks.rows[0].count, 0, 'startup must release its session advisory lock');
  } finally {
    await pool.end();
    await fixture.close();
  }
});
