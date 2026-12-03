import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createTestDatabaseThrough, migrateTestDatabaseThrough } from '../src/db/testing';
import { poolOf } from '../src/testing/collector-matcher';

test('0082 archive upgrades to the deployed 0088 ledger and opens again with identical account and message keys', async (t) => {
  assert.ok(process.env.WEIBO_CHAT_TEST_DATABASE_URL, 'Set a dedicated PostgreSQL test URL');
  const db = await createTestDatabaseThrough(82);
  t.after(() => db.close());
  const pool = poolOf(db);
  await pool.query(`INSERT INTO accounts(account_id,owner_user_id,uid,profile_dir,cookies_json,enabled,updated_at)
    VALUES ('alias','legacy-owner','91001','/fixture','[{"name":"fixture","value":"local"}]',1,1)`);
  await pool.query(
    "INSERT INTO groups(account_id,group_id,name,updated_at) VALUES ('alias','7','Archive',1)",
  );
  await pool.query(`INSERT INTO messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at)
    VALUES ('alias','7','9007199254740993',1700000000,'original','{}',1,1)`);
  for (let pass = 0; pass < 2; pass++) {
    await migrateTestDatabaseThrough(pool, 88);
    const ledger = await pool.query('select hash,created_at from __drizzle_migrations order by created_at');
    assert.equal(ledger.rowCount, 89);
    const account = await pool.query(
      'select account_id,owner_user_id,uid,profile_dir,cookies_json,session_generation from accounts',
    );
    const messages = await pool.query(
      'select account_id,group_id,message_id,message_time,content from messages',
    );
    const actual = { tail: ledger.rows.slice(-6), account: account.rows, messages: messages.rows };
    assert.deepEqual(actual, JSON.parse(readFileSync('contracts/db/upgraded-0082.json', 'utf8')));
  }
});
