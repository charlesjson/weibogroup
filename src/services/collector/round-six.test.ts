import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { drizzle } from 'drizzle-orm/node-postgres';
import { ChatDatabase } from '../../db/index.js';
import { BOOTSTRAP_OWNER_ID as owner } from '../../db/ownership.js';
import { createTestDatabaseThrough, migrateTestDatabaseThrough } from '../../db/testing.js';
import { INGEST_SOURCES } from '../../notify/ingest-sources.js';
import { bootMatcher, matcherPass, monitorRule, poolOf } from '../../testing/collector-matcher.js';
import {
  deployed0082,
  historicalChannelUpdater,
  historicalWorker,
  historicalWriter,
} from '../../testing/legacy-collector.js';

const exec = promisify(execFile);
const warning = '20 撤回了一条消息';
const original20 = 'origin_keyword 20';
const original21 = 'origin_keyword 21';

test('early channel transaction after lost writeback cannot authorize a second send', async (t) => {
  const oldMatcher = historicalWorker(t, 'matcher');
  const oldDelivery = historicalWorker(t, 'telegramworker');
  const reviewMatcher = historicalWorker(t, 'matcher', 'df7b40adcae32206d4c4a0af1edc95a380776cfb');
  const updateNotificationChannel = historicalChannelUpdater(t);
  const binDir = mkdtempSync(join(tmpdir(), 'recall-current-worker-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  const currentDelivery = join(binDir, 'worker');
  execFileSync('go', ['test', '-c', '-o', currentDelivery, './telegramworker']);

  const matcherBin = join(binDir, 'matcher');
  execFileSync('go', ['build', '-o', matcherBin, './matcher']);
  for (const start of [
    '0082',
    '0084',
    'old0085',
    'old0086',
    'old0087',
    'old0087-vacant',
    'old0087-unreadable',
    'old0087-sending',
    'old0087-sent',
    'df7b0086',
    'df7b0087',
  ]) {
    await t.test(start, async (t) => {
      const db = await createTestDatabaseThrough(82);
      t.after(() => db.close());
      const pool = poolOf(db);
      const env = { ...process.env, COLLECTOR_FIXTURE_SCHEMA_URL: pool.options.connectionString };
      const writer = historicalWriter(t, deployed0082, db);
      const runMatcher = matcherPass(t, db);
      const priorMatcher = (bin = oldMatcher) =>
        execFileSync(bin, ['-test.run=^TestCollectorMatcherPass$'], { env });
      const calls: { chat_id: string; text: string }[] = [];
      const provider = createServer(async (req, res) => {
        if (!req.url?.endsWith('/sendMessage')) {
          res.writeHead(404).end();
          return;
        }
        const chunks: Buffer[] = [];
        for await (const b of req) chunks.push(b);
        const { chat_id, text } = JSON.parse(Buffer.concat(chunks).toString());
        calls.push({ chat_id, text });
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ ok: true, result: { message_id: calls.length } }));
      });
      await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r));
      t.after(() => new Promise<void>((r) => provider.close(() => r())));
      await pool.query(
        "insert into accounts(account_id,owner_user_id,uid,label,profile_dir,enabled,updated_at) values('fixture',$1,'91001','fixture','/fixture',1,1)",
        [owner],
      );
      await pool.query(
        "insert into groups(account_id,group_id,name,updated_at) values('fixture','7','Group',1)",
      );
      const rule = await monitorRule(db, ['撤回', 'origin_keyword'], [], [...INGEST_SOURCES]);
      await pool.query("update monitor_rule_destinations set template='{{content}}'");
      const channel = (
        await pool.query("update telegram_bots set api_root=$1,proxy_type='none' returning id", [
          'http://127.0.0.1:' + (provider.address() as AddressInfo).port,
        ])
      ).rows[0].id;

      const early = await pool.connect();
      try {
        await early.query('begin');
        const {
          rows: [clock],
        } = await early.query('select extract(epoch from now())::int as disabled_at');
        // Database timestamps round seconds, while the historical matcher stores
        // Unix seconds. Advance past both clocks' next tick before writing.
        await pool.query(
          'select pg_sleep(greatest(0, $1::int + 1.05 - extract(epoch from clock_timestamp())))',
          [clock.disabled_at],
        );
        writer('notice-text', '20', warning);
        writer('notice', '21'); // invalid payload: the matcher never creates this destination's job
        priorMatcher();
        const events = (
          await pool.query('select message_id,status,error from alert_events order by message_id')
        ).rows;
        assert.deepEqual(events, [
          { message_id: '20', status: 'done', error: null },
          { message_id: '21', status: 'dead', error: 'invalid alert payload' },
        ]);
        const jobs = (await pool.query('select id from push_jobs')).rows;
        assert.equal(jobs.length, 1);
        await pool.query(
          "create function fail_success() returns trigger language plpgsql as $$ begin if new.status='sent' then raise exception 'fixture lost writeback'; end if; return new; end $$",
        );
        await pool.query(
          'create trigger fail_success before update on push_jobs for each row execute function fail_success()',
        );
        await exec(oldDelivery, ['-test.run=^TestRecallUpgradeQueue$'], {
          env: { ...env, RECALL_FIXTURE_JOB_ID: String(jobs[0].id) },
        });
        assert.deepEqual(calls, [{ chat_id: 'fixture-chat', text: warning }]);
        await pool.query('drop trigger fail_success on push_jobs');
        await updateNotificationChannel(drizzle(early), {
          platform: 'telegram',
          channelConfigId: channel,
          ownerUserId: owner,
          enabled: false,
        });
        await early.query('commit');
      } catch (err) {
        await early.query('rollback');
        throw err;
      } finally {
        early.release();
      }
      const [before] = (
        await pool.query(`select j.id,j.alert_event_id,j.destination_id,j.status,j.attempts,j.claimed_at,j.sent_at,
        ch.updated_at<a.created_at as old_channel,j.updated_at<j.created_at as inverted_job
        from push_jobs j join alert_events a on a.id=j.alert_event_id join notification_channels ch
        on (j.platform,j.channel_config_id,j.owner_user_id)=(ch.platform,ch.channel_config_id,ch.owner_user_id)`)
      ).rows;
      assert.deepEqual(
        [
          before.status,
          before.attempts,
          before.claimed_at,
          before.sent_at,
          before.old_channel,
          before.inverted_job,
        ],
        ['queued', 0, null, null, true, true],
      );
      writer('original', '20', original20);
      writer('original', '21', original21);
      if (start === '0084') await migrateTestDatabaseThrough(pool, 84);
      if (start.startsWith('old')) {
        await migrateTestDatabaseThrough(pool, 85, 'c0fd9d9');
        if (start !== 'old0087-vacant') priorMatcher();
      }
      const unreadable = start === 'old0087-unreadable';
      if (unreadable) {
        // The original event marker survives frozen 0085 even if the stored
        // job text can no longer identify a message. Frozen 0086 skips it.
        await pool.query("update push_jobs set alert_json='truncated' where id=$1", [before.id]);
      }
      if (start === 'old0086' || start.startsWith('old0087')) {
        await migrateTestDatabaseThrough(pool, 86, 'd48c91e');
        if (start !== 'old0087-vacant') priorMatcher(reviewMatcher);
      }
      if (start.startsWith('df7b')) {
        await migrateTestDatabaseThrough(pool, start === 'df7b0086' ? 86 : 87, 'df7b40a');
        priorMatcher(reviewMatcher);
      }
      if (start.startsWith('old0087')) {
        await migrateTestDatabaseThrough(pool, 87, 'df7b40a');
        if (start !== 'old0087-vacant') priorMatcher(reviewMatcher);
        assert.equal(
          (
            await pool.query("select recall_repair->>'outcome' outcome from push_jobs where id=$1", [
              before.id,
            ])
          ).rows[0].outcome,
          unreadable ? null : 'undelivered',
        );
      }
      const drain = (bin: string) =>
        exec(bin, ['-test.run=^TestRecallUpgradeQueue$'], {
          env: { ...env, RECALL_FIXTURE_OPERATION: 'drain' },
        });
      const firstCopyAlreadySent = start === 'old0087-sent';
      const copyLostWriteback = start === 'old0087-sending';
      if (firstCopyAlreadySent) {
        await db.telegram.upsertTelegramBot({ id: channel, ownerUserId: owner, enabled: true });
        await drain(oldDelivery);
        assert.equal(calls.filter((c) => c.text === original20).length, 1);
      }
      if (copyLostWriteback) {
        await db.telegram.upsertTelegramBot({ id: channel, ownerUserId: owner, enabled: true });
        const copy = (
          await pool.query(
            "select id from push_jobs where alert_event_id=$1 and destination_id=$2 and status='queued'",
            [before.alert_event_id, before.destination_id],
          )
        ).rows[0];
        await pool.query(
          'create trigger fail_success before update on push_jobs for each row execute function fail_success()',
        );
        await exec(oldDelivery, ['-test.run=^TestRecallUpgradeQueue$'], {
          env: { ...env, RECALL_FIXTURE_JOB_ID: String(copy.id) },
        });
        await pool.query('drop trigger fail_success on push_jobs');
        assert.equal(calls.filter((c) => c.text === original20).length, 1);
      }
      if (start === 'old0087-vacant') {
        assert.deepEqual(
          (
            await pool.query('select id from push_jobs where alert_event_id=$1 and destination_id=$2', [
              before.alert_event_id,
              before.destination_id,
            ])
          ).rows,
          [],
        );
      }
      for (let i = 0; i < 2; i++) {
        await bootMatcher(t, db, matcherBin);
        const next = await ChatDatabase.open(pool.options.connectionString);
        await next.close();
        runMatcher();
      }
      await db.telegram.upsertTelegramBot({ id: channel, ownerUserId: owner, enabled: true });
      await drain(currentDelivery);
      runMatcher();
      await drain(currentDelivery);
      assert.deepEqual(
        calls.filter((c) => c.text === warning || c.text === original20),
        [
          { chat_id: 'fixture-chat', text: warning },
          ...(firstCopyAlreadySent || copyLostWriteback
            ? [{ chat_id: 'fixture-chat', text: original20 }]
            : []),
        ],
        'per-event/destination external sends across the upgrade',
      );
      assert.deepEqual(
        calls.filter((c) => c.text === original21),
        [{ chat_id: 'fixture-chat', text: original21 }],
      );
      assert.equal(calls.length, firstCopyAlreadySent || copyLostWriteback ? 3 : 2);
      const [old] = (
        await pool.query('select status,recall_repair,alert_json from push_jobs where id=$1', [before.id])
      ).rows;
      assert.equal(old.status, 'cancelled');
      assert.equal(old.recall_repair.outcome, 'unknown');
      if (!unreadable && (start === 'old0086' || start.startsWith('old0087') || start.startsWith('df7b')))
        assert.equal(old.recall_repair.priorOutcome, 'undelivered');
      if (firstCopyAlreadySent || copyLostWriteback) {
        const copyAudit = (
          await pool.query(
            'select recall_repair,alert_json from push_jobs where alert_event_id=$1 and destination_id=$2',
            [before.alert_event_id, before.destination_id],
          )
        ).rows[0];
        assert.equal(copyAudit.recall_repair.outcome, firstCopyAlreadySent ? 'delivered' : 'unknown');
        assert.equal(JSON.parse(copyAudit.alert_json).content, original20);
      }
      if (unreadable) assert.equal(old.alert_json, 'truncated');
      else assert.equal(JSON.parse(old.alert_json).content, warning);
      const positive = (
        await pool.query(`select j.destination_id,j.status,j.rule_id,j.alert_json::jsonb->>'content' as content,
          r.prior_state->>'error' as previous_error
        from alert_events a join recall_event_repairs r on r.alert_event_id=a.id
        join push_jobs j on j.alert_event_id=a.id where a.message_id='21'`)
      ).rows;
      assert.deepEqual(positive, [
        {
          destination_id: before.destination_id,
          status: 'sent',
          rule_id: rule.id,
          content: original21,
          previous_error: 'invalid alert payload',
        },
      ]);
      const reserved = (
        await pool.query('select status from push_jobs where alert_event_id=$1 and destination_id=$2', [
          before.alert_event_id,
          before.destination_id,
        ])
      ).rows;
      assert.deepEqual(reserved, [{ status: firstCopyAlreadySent ? 'sent' : 'cancelled' }]);
      assert.deepEqual(
        (
          await pool.query(
            "select message_id,rule_id from rule_hits where matched_keyword='origin_keyword' order by message_id",
          )
        ).rows,
        ['20', '21'].map((message_id) => ({ message_id, rule_id: rule.id })),
      );
    });
  }
});
