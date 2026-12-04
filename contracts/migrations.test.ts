import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createTestDatabaseThrough } from '../src/db/testing';
import { ChatDatabase } from '../src/db';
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
    const opened = await ChatDatabase.open(pool.options.connectionString);
    try {
      const restarted = poolOf(opened);
      const ledger = await restarted.query(
        'select hash,created_at from __drizzle_migrations order by created_at',
      );
      assert.equal(ledger.rowCount, 91);
      assert.deepEqual(ledger.rows[89], {
        hash: 'de897704b929dc00cb18d377ca75eb4e06f646587347bb859af2f83623199655',
        created_at: '1796332234957',
      });
      assert.deepEqual(ledger.rows[90], {
        hash: '1b64ead34c5efd894927333f8c7961acfe83ec87d640f502f70d8b2391fd4911',
        created_at: '1796379552752',
      });
      const account = await restarted.query(
        'select account_id,owner_user_id,uid,profile_dir,cookies_json,session_generation from accounts',
      );
      const messages = await restarted.query(
        'select account_id,group_id,message_id,message_time,content from messages',
      );
      const objects = await restarted.query(`select
      to_regclass('message_recalls') is not null as recalls,
      to_regclass('webim_inbox') is not null as inbox,
      exists(select 1 from pg_constraint where conrelid='push_jobs'::regclass and
        conname='uq_push_jobs_alert_destination' and pg_get_constraintdef(oid)='UNIQUE (alert_event_id, destination_id)') as slot,
      exists(select 1 from information_schema.columns where table_schema=current_schema()
        and table_name='push_jobs' and column_name='recall_repair' and data_type='jsonb') as repair`);
      assert.deepEqual(objects.rows, [{ recalls: true, inbox: true, slot: true, repair: true }]);
      const actual = {
        ledgerSha256: createHash('sha256')
          .update(JSON.stringify(ledger.rows.slice(0, 89)))
          .digest('hex'),
        tail: ledger.rows.slice(83, 89),
        account: account.rows,
        messages: messages.rows,
      };
      assert.deepEqual(actual, JSON.parse(readFileSync('contracts/db/upgraded-0082.json', 'utf8')));
    } finally {
      await opened.close();
    }
  }
});
