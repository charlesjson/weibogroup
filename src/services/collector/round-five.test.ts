import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ChatDatabase } from '../../db/index.js';
import { BOOTSTRAP_OWNER_ID as owner } from '../../db/ownership.js';
import { createTestDatabaseThrough, migrateTestDatabaseThrough } from '../../db/testing.js';
import { INGEST_SOURCES } from '../../notify/ingest-sources.js';
import { matcherPass, monitorRule, poolOf } from '../../testing/collector-matcher.js';
import { deployed0082, historicalDeliveryWorker, historicalWriter } from '../../testing/legacy-collector.js';
import { createPublisherStub, ScriptedWeiboGateway } from '../../testing/fake-weibo.js';
import { persistPublication } from './webim-stream.js';
import { persistMessagesAtomically } from './messages.js';

const group = { accountId: 'fixture', id: '7', name: 'Group' };
const origin = (id: string) => ({
  id,
  gid: '7',
  type: 321,
  time: 1711111111,
  from_uid: '42',
  from_user: { id: '42', screen_name: 'Author' },
  content: 'origin_keyword',
});
const notice = '某人撤回了一条消息';
const stale = { content: notice, senderUid: '', senderName: '', messageTime: 1711119999, groupName: 'Group' };
const fidQueue = { enqueue() {}, async drain() {} };
async function legacy(t: TestContext, version: number, historical = false) {
  const db = await createTestDatabaseThrough(version, historical ? 'c0fd9d9' : 'current');
  t.after(() => db.close());
  const p = poolOf(db);
  await p.query(
    "insert into accounts(account_id,uid,owner_user_id,label,profile_dir,enabled,updated_at) values('fixture','91001',$1,'fixture','/fixture',1,1)",
    [owner],
  );
  await p.query("insert into groups(account_id,group_id,name,updated_at) values('fixture','7','Group',1)");
  return db;
}
async function open(t: TestContext, db: ChatDatabase) {
  const fresh = await ChatDatabase.open(poolOf(db).options.connectionString);
  t.after(() => fresh.close());
  return fresh;
}
function binary(t: TestContext, pkg: string, isTest = false) {
  const d = mkdtempSync(join(tmpdir(), 'fifth-review-'));
  t.after(() => rmSync(d, { force: true, recursive: true }));
  const exe = join(d, 'worker');
  execFileSync('go', [...(isTest ? ['test', '-c'] : ['build']), '-o', exe, './' + pkg]);
  return exe;
}
async function boot(t: TestContext, db: ChatDatabase, bin: string) {
  const d = mkdtempSync(join(tmpdir(), 'matcher-log-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const child = spawn(bin, [], {
    env: {
      ...process.env,
      WEIBO_CHAT_DB_URL: poolOf(db).options.connectionString,
      WEIBO_CHAT_CONFIG: '',
      WEIBOGROUP_LAZYCAT_MATCHER: '',
      LOG_DIR: d,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let started = false;
  const closed = new Promise((r) => child.once('close', r));
  child.stdout.on('data', (buf) => {
    if (String(buf).includes('matcher starting')) started = true;
  });
  child.stderr.resume();
  try {
    const deadline = Date.now() + 12000;
    while (!started && child.exitCode == null && Date.now() < deadline) await delay(30);
    assert.ok(started, 'production matcher completed migrations');
  } finally {
    child.kill('SIGTERM');
    assert.equal(await closed, 0);
  }
}
for (const frozen of [false, true]) {
  test(`0082 template-only notice and original written by deployed collector recover the dead outbox (${frozen ? 'already ran historical 0086' : 'direct upgrade'})`, async (t) => {
    const db = await legacy(t, 82),
      p = poolOf(db),
      run = matcherPass(t, db),
      writer = historicalWriter(t, deployed0082, db);
    const all = await monitorRule(db, 'origin_keyword', ['42'], [...INGEST_SOURCES]);
    await monitorRule(db, 'origin_keyword', ['42'], ['realtime']);
    await monitorRule(db, 'origin_keyword', ['42'], ['catchup']);
    writer('notice');
    run();
    const before = (
      await p.query('select id,message_id,status,error,payload_json from alert_events order by message_id')
    ).rows;
    assert.equal(before.length, 3);
    for (const r of before) {
      assert.equal(r.error, 'invalid alert payload');
      assert.equal(r.status, 'dead');
      assert.equal(JSON.parse(r.payload_json).content, '');
    }
    writer('original');
    assert.deepEqual(
      (
        await p.query(
          'select message_id,content,sender_uid,source,is_recalled from messages order by message_id',
        )
      ).rows,
      ['20', '21', '22'].map((id) => ({
        message_id: id,
        content: 'origin_keyword',
        sender_uid: '42',
        source: 'realtime',
        is_recalled: id === '22' ? 0 : 1,
      })),
    );
    await p.query("update messages set is_deleted=1,deleted_at=1 where message_id='21'");
    if (frozen) {
      await migrateTestDatabaseThrough(p, 86, 'd48c91e');
      run();
      assert.equal((await p.query('select count(*)::int n from rule_hits')).rows[0].n, 0);
    }
    const fresh = await open(t, db);
    run();
    for (const id of ['20', '21', '22'])
      await persistMessagesAtomically(fresh, group, [origin(id)], fidQueue, 'latest-poll');
    await open(t, db);
    run();
    const events = (
      await p.query(
        'select a.id,a.message_id,a.status,a.source,a.payload_json,r.prior_state audit from alert_events a left join recall_event_repairs r on r.alert_event_id=a.id order by a.message_id',
      )
    ).rows;
    assert.deepEqual(
      events.map((e) => e.id),
      before.map((e) => e.id),
    );
    assert.deepEqual(
      events.map((e) => e.status),
      ['done', 'suppressed-deleted', 'dead'],
    );
    assert.equal(events[0].source, 'unknown');
    assert.deepEqual(JSON.parse(events[0].payload_json), {
      content: 'origin_keyword',
      senderUid: '42',
      senderName: 'Author',
      messageTime: 1711111111,
      groupName: 'Group',
    });
    for (const i of [0, 1]) {
      assert.equal(events[i].audit.payload, before[i].payload_json);
      assert.equal(events[i].audit.error, 'invalid alert payload');
    }
    assert.equal(events[2].audit, null);
    assert.equal(events[2].payload_json, before[2].payload_json);
    assert.deepEqual(
      (await p.query('select message_id,rule_id,sender_uid,message_time,matched_keyword from rule_hits'))
        .rows,
      [
        {
          message_id: '20',
          rule_id: all.id,
          sender_uid: '42',
          message_time: 1711111111,
          matched_keyword: 'origin_keyword',
        },
      ],
    );
    const jobs = (await p.query('select rule_id,alert_json::jsonb alert from push_jobs')).rows;
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].rule_id, all.id);
    assert.equal(jobs[0].alert.content, 'origin_keyword');
  });
}

for (const entry of ['Node', 'Go']) {
  test(`${entry} starts twice over historical 0085 with an unextractable Unicode inbox row`, async (t) => {
    const db = await legacy(t, 85, true),
      p = poolOf(db);
    historicalWriter(t, 'c0fd9d9865ecf737c58a21e1e0675e028d32917e', db)('inbox');
    const rows = () => p.query('select id,payload,digest,attempts,next_at from webim_inbox order by id');
    // Keep the corrupt retry out of the consumer's time window while checking
    // that startup preserves its exact persisted deadline, raw text and counter.
    await p.query(
      'update webim_inbox set next_at=extract(epoch from now())::int+3600 where id=(select min(id) from webim_inbox)',
    );
    const [bad, good] = (await rows()).rows;
    assert.equal(JSON.parse(bad.payload).info.content, 'x\u0000');
    assert.equal(bad.attempts, 1);
    assert.equal(good.attempts, 1);
    assert.deepEqual(
      (
        await p.query(
          "select payload is json object AS valid,pg_input_is_valid(payload,'jsonb') AS extractable from webim_inbox where id=$1",
          [bad.id],
        )
      ).rows,
      [{ valid: true, extractable: false }],
    );
    await assert.rejects(
      migrateTestDatabaseThrough(p, 86, 'd48c91e'),
      (err: Error) => (err.cause as { code?: string })?.code === '22P05',
    );
    assert.equal((await p.query('select count(*)::int n from __drizzle_migrations')).rows[0].n, 86);
    const bin = entry === 'Go' ? binary(t, 'matcher') : '';
    for (let i = 0; i < 2; i++) {
      if (bin) await boot(t, db, bin);
      else await open(t, db);
    }
    const fresh = await open(t, db);
    assert.equal((await p.query('select count(*)::int n from __drizzle_migrations')).rows[0].n, 88);
    const [retained, healthy] = (await rows()).rows;
    assert.deepEqual(retained, bad);
    assert.equal(healthy.attempts, 0);
    assert.equal(healthy.next_at, good.next_at);
    await p.query('update webim_inbox set next_at=1 where id=$1', [good.id]);
    const event = await fresh.webimInbox.next('fixture');
    assert.equal(event?.id, good.id);
    assert.equal(
      await persistPublication(
        fresh,
        createPublisherStub(),
        new ScriptedWeiboGateway(),
        group,
        fidQueue,
        event!.payload,
      ),
      'processed',
    );
    await fresh.webimInbox.acknowledge('fixture', event!.id);
    assert.deepEqual((await rows()).rows, [bad]);
    assert.equal(
      (await p.query("select content from messages where message_id='21'")).rows[0].content,
      'valid',
    );
  });
}

async function seedDeliveries(db: ChatDatabase) {
  const rule = await monitorRule(db, ['撤回', 'origin_keyword'], [], [...INGEST_SOURCES]),
    p = poolOf(db);
  // These fixture channels were configured before the first event.
  await p.query('update notification_channels set created_at=1,updated_at=1');
  for (const id of ['40', '41', '42', '46']) {
    const m = origin(id);
    await p.query(
      `insert into messages(account_id,group_id,message_id,message_time,sender_uid,sender_name,content,message_type,
    source,alert_eligible,is_recalled,recall_placeholder,raw_json,inserted_at,updated_at)
    values('fixture','7',$1,$2,'42','Author',$3,321,'realtime',1,1,0,$4,1,1)`,
      [id, m.time, m.content, JSON.stringify(m)],
    );
    await db.alerts.insertAlertEvent({
      accountId: 'fixture',
      groupId: '7',
      messageId: id,
      source: 'realtime',
      payloadJson: JSON.stringify(stale),
    });
  }
  return rule.id;
}
for (const start of ['0084', 'frozen0085', 'frozen0086', 'd48c0086']) {
  test(`previous accepted sends survive lease reclaim and a final 403 or 429 without another delivery (${start})`, async (t) => {
    const db = await legacy(t, 84),
      p = poolOf(db),
      run = matcherPass(t, db),
      rule = await seedDeliveries(db);
    run();
    const jobs = (
      await p.query("select id,alert_event_id,alert_json::json->>'messageId' mid from push_jobs order by id")
    ).rows;
    assert.deepEqual(
      jobs.map((j) => j.mid),
      ['40', '41', '42', '46'],
    );
    const exe = historicalDeliveryWorker(t);
    for (const [n, code] of [
      [0, 403],
      [1, 429],
      [2, 200],
    ]) {
      execFileSync(exe, ['-test.run=^TestRecallRepairLostAcknowledgement$'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          COLLECTOR_FIXTURE_SCHEMA_URL: p.options.connectionString,
          RECALL_FIXTURE_JOB_ID: String(jobs[n].id),
          RECALL_FIXTURE_SECOND_STATUS: String(code),
        },
      });
    }
    const recorded = (
      await p.query('select status,attempts,sent_at is not null as sent from push_jobs order by id')
    ).rows;
    assert.deepEqual(recorded, [
      { status: 'dead', attempts: 0, sent: false },
      { status: 'failed', attempts: 1, sent: false },
      { status: 'sent', attempts: 0, sent: true },
      { status: 'queued', attempts: 0, sent: false },
    ]);
    assert.deepEqual(
      (
        await p.query(
          "select action, detail_json->>'errorCode' as code from activity_logs where kind='delivery' order by id",
        )
      ).rows,
      [
        { action: 'push.dead', code: '403' },
        { action: 'push.failed', code: '429' },
      ],
    );
    const applied86 = start === 'frozen0086' || start === 'd48c0086';
    if (start === 'frozen0085' || start === 'frozen0086') {
      await migrateTestDatabaseThrough(p, 85, 'c0fd9d9');
      run();
    }
    if (applied86) {
      await migrateTestDatabaseThrough(p, 86, 'd48c91e');
      run();
      // Previous code incorrectly queued both originals. Model a correction
      // already acknowledged for 41; 40 is still safely correctable.
      const prior = (
        await p.query("select id,alert_json::json->>'messageId' mid from push_jobs where status='queued'")
      ).rows;
      assert.deepEqual(prior.map((j) => j.mid).sort(), ['40', '41', '46']);
      const sent = prior.find((j) => j.mid === '41')!;
      execFileSync(exe, ['-test.run=^TestRecallRepairLostAcknowledgement$'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          COLLECTOR_FIXTURE_SCHEMA_URL: p.options.connectionString,
          RECALL_FIXTURE_JOB_ID: String(sent.id),
          RECALL_FIXTURE_SECOND_STATUS: '200',
        },
      });
    }
    const fresh = await open(t, db);
    run();
    for (const { mid } of jobs)
      await persistMessagesAtomically(fresh, group, [origin(mid)], fidQueue, 'latest-poll');
    await open(t, db);
    run();
    const active = (
      await p.query("select id,rule_id,alert_json::jsonb as alert from push_jobs where status='queued'")
    ).rows;
    assert.equal(active.length, 1);
    assert.equal(active[0].rule_id, rule);
    assert.equal(active[0].alert.messageId, '46');
    assert.equal(active[0].alert.content, 'origin_keyword');
    assert.deepEqual(active[0].alert.matchedKeywords, ['origin_keyword']);
    assert.equal(active[0].alert.senderName, 'Author');
    assert.equal(active[0].alert.messageTime, 1711111111);
    assert.deepEqual(
      (
        await p.query(
          "select message_id,rule_id,sender_uid from rule_hits where matched_keyword='origin_keyword' order by message_id",
        )
      ).rows,
      jobs.map((j) => ({ message_id: j.mid, rule_id: rule, sender_uid: '42' })),
    );
    for (const [idx, expect] of ['unknown', 'unknown', 'delivered', 'undelivered'].entries()) {
      const j = jobs[idx];
      const [old] = (
        await p.query(
          'select alert_json::jsonb as payload, recall_repair as audit from push_jobs where id=$1',
          [j.id],
        )
      ).rows;
      assert.equal(old.audit.outcome, expect);
      assert.equal(old.payload.content, notice);
      const reserved = (
        await p.query('select status,alert_json::jsonb as body from push_jobs where alert_event_id=$1', [
          j.alert_event_id,
        ])
      ).rows;
      assert.equal(reserved.length, 1);
      assert.equal(
        reserved[0].status,
        idx === 3 ? 'queued' : idx === 2 || (idx === 1 && applied86) ? 'sent' : 'cancelled',
      );
    }
    execFileSync(binary(t, 'telegramworker', true), ['-test.run=^TestRecallRepairLostAcknowledgement$'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        COLLECTOR_FIXTURE_SCHEMA_URL: p.options.connectionString,
        RECALL_FIXTURE_JOB_ID: String(active[0].id),
        RECALL_FIXTURE_SECOND_STATUS: '200',
        RECALL_FIXTURE_FINAL_DRAIN: '1',
      },
    });
    run();
    assert.equal(
      (
        await p.query(
          "select count(*)::int n from push_jobs where status in ('queued','sending','failed','delivering')",
        )
      ).rows[0].n,
      0,
    );
  });
}

for (const previous86 of [false, true]) {
  test(`channel disable returns a reclaimed send to queued after external success (historical 0086: ${previous86})`, async (t) => {
    const db = await legacy(t, 84),
      p = poolOf(db),
      consume = matcherPass(t, db);
    await seedDeliveries(db);
    consume();
    const job = (
      await p.query('select id,alert_event_id,channel_config_id from push_jobs order by id limit 1')
    ).rows[0];
    execFileSync(historicalDeliveryWorker(t), ['-test.run=^TestRecallRepairLostAcknowledgement$'], {
      env: {
        ...process.env,
        COLLECTOR_FIXTURE_SCHEMA_URL: p.options.connectionString,
        RECALL_FIXTURE_JOB_ID: String(job.id),
        RECALL_FIXTURE_SECOND_STATUS: '429',
        RECALL_FIXTURE_PAUSE_RECLAIM: '1',
      },
    });
    for (const enabled of [false, true]) {
      await db.telegram.upsertTelegramBot({ id: job.channel_config_id, ownerUserId: owner, enabled });
    }
    assert.deepEqual(
      (
        await p.query('select status,attempts,claimed_at,last_error,sent_at from push_jobs where id=$1', [
          job.id,
        ])
      ).rows,
      [{ status: 'queued', attempts: 0, claimed_at: null, last_error: null, sent_at: null }],
    );
    if (previous86) {
      await migrateTestDatabaseThrough(p, 85, 'c0fd9d9');
      consume();
      await migrateTestDatabaseThrough(p, 86, 'd48c91e');
      consume();
    }
    await open(t, db);
    consume();
    assert.equal(
      (await p.query('select recall_repair from push_jobs where id=$1', [job.id])).rows[0].recall_repair
        .outcome,
      'unknown',
    );
    const reserved = (
      await p.query('select status from push_jobs where alert_event_id=$1', [job.alert_event_id])
    ).rows;
    assert.deepEqual(reserved, [{ status: 'cancelled' }]);
    assert.equal(
      (
        await p.query(
          "select count(*)::int n from rule_hits where message_id='40' and matched_keyword='origin_keyword'",
        )
      ).rows[0].n,
      1,
    );
  });
}

test('unextractable legacy alert and delivery JSON is never used as evidence for reassignment', async (t) => {
  const db = await legacy(t, 84),
    p = poolOf(db),
    consume = matcherPass(t, db);
  await seedDeliveries(db);
  consume();
  const bad = JSON.stringify({
    accountId: 'fixture',
    groupId: '7',
    messageId: '40',
    content: 'old\u0000notice',
    senderUid: '',
  });
  await p.query("update alert_events set payload_json=$1 where message_id='40'", [bad]);
  await p.query(
    "update push_jobs set alert_json=$1 where alert_event_id=(select id from alert_events where message_id='40')",
    [bad],
  );
  // The historical detached-marker branch must also check the whole value
  // before trying to extract even a clean accountId from it.
  await p.query(
    "update push_jobs set last_error='Superseded recall placeholder event '||alert_event_id, alert_event_id=null,status='cancelled' where alert_json=$1",
    [bad],
  );
  await open(t, db);
  assert.deepEqual(
    (await p.query("select status,payload_json from alert_events where message_id='40'")).rows,
    [{ status: 'done', payload_json: bad }],
  );
  assert.deepEqual(
    (await p.query('select status,alert_event_id,recall_repair from push_jobs where alert_json=$1', [bad]))
      .rows,
    [{ status: 'cancelled', alert_event_id: null, recall_repair: null }],
  );
});

test('shipped migration baselines are byte-identifiable', () => {
  for (const [file, hash] of [
    ['0085_webim_delivery_c0fd9d9.sql', '82be5ac6dddbddaccdd6e5c551ba0d8c7499044999659f520699e9a11e27c9df'],
    ['0085_webim_delivery_d48c91e.sql', 'dc12f05c570aee1311ce62f25a1adde29b785c0d609d55cb548b937e2ddba712'],
    [
      '0086_recall_alert_evidence_d48c91e.sql',
      'b620b9b17f3523cb54d220b71a8a67da1a0c4867a6cd28e189f0babb0911f64d',
    ],
  ])
    assert.equal(
      createHash('sha256')
        .update(readFileSync('src/testing/fixtures/' + file))
        .digest('hex'),
      hash,
    );
});

test('a normal reread supplies a legacy dead recall’s missing original after migration; rollback preserves the old slot', async (t) => {
  const db = await legacy(t, 82),
    p = poolOf(db),
    run = matcherPass(t, db),
    write = historicalWriter(t, deployed0082, db);
  const rule = await monitorRule(db, 'origin_keyword', ['42'], [...INGEST_SOURCES]);
  write('notice');
  run();
  write('incomplete-original');
  const fresh = await open(t, db);
  const events = () => p.query("select id,status,payload_json from alert_events where message_id='20'");
  const [before] = (await events()).rows;
  assert.equal(before.status, 'dead');
  assert.equal(JSON.parse(before.payload_json).content, '');
  await assert.rejects(
    persistMessagesAtomically(fresh, group, [origin('20')], fidQueue, 'latest-poll', async () => {
      const [visible] = (await events()).rows;
      assert.equal(visible.status, 'dead');
      throw new Error('rollback repair');
    }),
    /rollback repair/,
  );
  assert.deepEqual((await events()).rows, [before]);
  assert.equal(
    (await p.query('select count(*)::int n from recall_event_repairs where alert_event_id=$1', [before.id]))
      .rows[0].n,
    0,
  );
  for (let i = 0; i < 2; i++) {
    await persistMessagesAtomically(fresh, group, [origin('20')], fidQueue, 'latest-poll');
    run();
  }
  const [after] = (await events()).rows;
  assert.equal(after.id, before.id);
  assert.equal(after.status, 'done');
  assert.equal(JSON.parse(after.payload_json).content, 'origin_keyword');
  assert.deepEqual((await p.query('select message_id,rule_id from rule_hits')).rows, [
    { message_id: '20', rule_id: rule.id },
  ]);
  assert.equal((await p.query('select count(*)::int n from push_jobs')).rows[0].n, 1);
  // A first eligible observation, unlike a mere replay, proves its source.
  await p.query("update messages set alert_eligible=0 where message_id='21'");
  await persistMessagesAtomically(fresh, group, [origin('21')], fidQueue, 'catchup');
  run();
  assert.deepEqual((await p.query("select source,status from alert_events where message_id='21'")).rows, [
    { source: 'catchup', status: 'done' },
  ]);
});
