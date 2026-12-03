import { loadConfig } from '../../config.js';
import assert from 'node:assert/strict';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import pino from 'pino';
import { ChatDatabase } from '../../db/index.js';
import { BOOTSTRAP_OWNER_ID as owner } from '../../db/ownership.js';
import { createTestDatabaseThrough, migrateTestDatabaseThrough } from '../../db/testing.js';
import { matcherPass, monitorRule, poolOf } from '../../testing/collector-matcher.js';
import { INGEST_SOURCES } from '../../notify/ingest-sources.js';
import { createPublisherStub, ScriptedWeiboGateway } from '../../testing/fake-weibo.js';
import { persistMessagesAtomically, pollLatest } from './messages.js';
import { consumePush, persistPublication } from './webim-stream.js';
import { AccountSessionGovernor } from './governor.js';
import { WeiboApiError } from '../../weibo/api.js';

const group = { accountId: 'test', id: '7', name: 'fixture-group' };
const original = (id: string) => ({
  gid: group.id,
  id,
  type: 321,
  media_type: 0,
  time: 1711111111,
  from_uid: '42',
  from_user: { id: '42', screen_name: 'Author' },
  content: 'original origin_keyword',
});
const notice = '某人撤回了一条消息';
const wrong = {
  content: notice,
  senderUid: '',
  senderName: '',
  messageTime: 1711119999,
  groupName: group.name,
};
const fidQueue = { enqueue() {}, async drain() {} };
const log = pino({ level: 'silent' });
async function oldDb(t: TestContext, version: number, historic = false) {
  const db = await createTestDatabaseThrough(version, historic ? 'c0fd9d9' : 'current');
  t.after(() => db.close());
  const p = poolOf(db);
  await p.query(
    "insert into accounts(account_id,owner_user_id,uid,label,profile_dir,enabled,updated_at) values('test',$1,'91001','fixture','/fixture',1,1)",
    [owner],
  );
  await p.query("insert into groups(account_id,group_id,name,updated_at) values('test','7',$1,1)", [
    group.name,
  ]);
  return db;
}
async function upgrade(t: TestContext, db: ChatDatabase) {
  const next = await ChatDatabase.open(poolOf(db).options.connectionString);
  t.after(() => next.close());
  return next;
}
async function legacy(db: ChatDatabase, id: string, placeholder = false) {
  const p = poolOf(db),
    raw = placeholder
      ? { gid: group.id, id, type: 344, time: wrong.messageTime, content: notice, ids: [id] }
      : original(id);
  await p.query(
    `insert into messages(account_id,group_id,message_id,message_time,sender_uid,sender_name,content,message_type,source,alert_eligible,is_recalled,recall_placeholder,raw_json,inserted_at,updated_at)
 values ('test','7',$1,$2,$3,$4,$5,$6,'realtime',1,1,$7,$8,1,1)`,
    [
      id,
      raw.time,
      placeholder ? null : '42',
      placeholder ? null : 'Author',
      raw.content,
      raw.type,
      placeholder ? 1 : 0,
      JSON.stringify(raw),
    ],
  );
  await db.alerts.insertAlertEvent({
    accountId: 'test',
    groupId: '7',
    messageId: id,
    source: 'realtime',
    payloadJson: JSON.stringify(wrong),
  });
}
function deliverResults(t: TestContext, db: ChatDatabase, results: Record<string, string[]>) {
  const dir = mkdtempSync(join(tmpdir(), 'delivery-results-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const bin = join(dir, 'worker.test');
  execFileSync('go', ['test', '-c', '-o', bin, './telegramworker']);
  execFileSync(bin, ['-test.run=^TestRecallRepairDeliveryResults$'], {
    env: {
      ...process.env,
      COLLECTOR_FIXTURE_SCHEMA_URL: poolOf(db).options.connectionString,
      RECALL_FIXTURE_RESULTS: JSON.stringify(results),
    },
  });
}

for (const historic of [false, true]) {
  test(`deleted originals stay suppressed and ambiguous provenance only matches unrestricted rules across ${historic ? 'shipped 0085' : '0084'}`, async (t) => {
    const db = await oldDb(t, 84),
      p = poolOf(db),
      consume = matcherPass(t, db);
    const rt = await monitorRule(db, 'origin_keyword', ['42'], ['realtime']);
    const cu = await monitorRule(db, 'origin_keyword', ['42'], ['catchup']);
    const unrestricted = await monitorRule(db, 'origin_keyword', ['42'], [...INGEST_SOURCES]);
    // These fixture channels were configured before the first event.
    await p.query('update notification_channels set created_at=1,updated_at=1');
    await legacy(db, '20');
    consume();
    assert.equal(await db.messages.deleteMessages('test', '7', owner), 1);
    await legacy(db, '21');
    consume();
    // Independent, matching original outbox evidence survives even if the old
    // message row itself records the notice's source.
    await legacy(db, '24');
    await p.query("update alert_events set source='catchup',payload_json=$1 where message_id='24'", [
      JSON.stringify({
        ...wrong,
        content: original('24').content,
        senderUid: '42',
        senderName: 'Author',
        messageTime: 1711111111,
      }),
    ]);
    assert.equal((await p.query('select count(*)::int n from push_jobs')).rows[0].n, 0);
    if (historic) {
      await migrateTestDatabaseThrough(p, 85, 'c0fd9d9');
      consume();
      assert.deepEqual(
        (await p.query("select rule_id from rule_hits where message_id='21' order by rule_id")).rows.map(
          (r) => r.rule_id,
        ),
        [rt.id, unrestricted.id].sort((a, b) => a - b),
        'historical 0085 guessed realtime',
      );
    }
    const updated = await upgrade(t, db);
    assert.equal(
      (await p.query("select status from alert_events where message_id='20'")).rows[0].status,
      'suppressed-deleted',
    );
    consume();
    assert.equal(
      (await p.query("select count(*)::int n from push_jobs where alert_json::json->>'messageId'='20'"))
        .rows[0].n,
      0,
    );
    // A stale claim that was pending just before soft deletion is also fenced at process time.
    await p.query("update alert_events set status='pending' where message_id='20'");
    consume();
    assert.equal(
      (await p.query("select status from alert_events where message_id='20'")).rows[0].status,
      'suppressed-deleted',
    );
    // A deleted awaiting slot must not wake even if real upstream replays it.
    await p.query("update alert_events set status='awaiting-original' where message_id='20'");
    await p.query("update messages set alert_eligible=0 where message_id='20'");
    for (const id of ['20', '21'])
      await persistMessagesAtomically(updated, group, [original(id)], fidQueue, 'realtime');
    consume();
    consume();
    assert.deepEqual(
      (
        await p.query(
          "select message_id,source from alert_events where message_id in ('20','21') order by id",
        )
      ).rows,
      [
        { message_id: '20', source: 'unknown' },
        { message_id: '21', source: 'unknown' },
      ],
    );
    assert.deepEqual(
      (await p.query("select message_id,rule_id from rule_hits where message_id<>'24'")).rows,
      [{ message_id: '21', rule_id: unrestricted.id }],
    );
    assert.deepEqual(
      (
        await p.query(
          "select alert_json::json->>'messageId' mid,alert_json::json->>'content' body from push_jobs where status='queued' and alert_json::json->>'messageId'<>'24'",
        )
      ).rows,
      historic ? [] : [{ mid: '21', body: original('21').content }],
    );
    assert.equal(
      (await p.query("select source from messages where message_id='24'")).rows[0].source,
      'catchup',
    );
    assert.deepEqual(
      (await p.query("select rule_id from rule_hits where message_id='24' order by rule_id")).rows.map(
        (r) => r.rule_id,
      ),
      [cu.id, unrestricted.id].sort((a, b) => a - b),
    );
    // New observations retain the actual original's source.
    for (const [id, source] of [
      ['22', 'realtime'],
      ['23', 'catchup'],
    ] as const) {
      await persistMessagesAtomically(
        updated,
        group,
        [{ ...original(id), type: 344, ids: [id], content: notice }],
        fidQueue,
        'realtime',
      );
      await persistMessagesAtomically(updated, group, [original(id)], fidQueue, source);
    }
    consume();
    consume();
    for (const [id, rule] of [
      ['22', rt.id],
      ['23', cu.id],
    ] as const) {
      assert.deepEqual(
        (await p.query('select rule_id from rule_hits where message_id=$1 order by rule_id', [id])).rows.map(
          (r) => r.rule_id,
        ),
        [rule, unrestricted.id].sort((a, b) => a - b),
      );
    }
  });
}

test('silent CLI restoration waits for an atomic eligible observation before a real matcher can use it', async (t) => {
  const db = await oldDb(t, 85, true),
    p = poolOf(db),
    consume = matcherPass(t, db);
  const rule = await monitorRule(db, 'origin_keyword', ['42'], ['latest-poll']);
  for (const id of ['30', '31']) {
    await legacy(db, id, true);
    await p.query('update messages set alert_eligible=0 where message_id=$1', [id]);
  }
  await p.query("update alert_events set status='awaiting-original'");
  const updated = await upgrade(t, db);
  await updated.messages.deleteMessages('test', '7', owner);
  // Both were trashed, explicitly restore the one live control before polling.
  await p.query("update messages set is_deleted=0,deleted_at=null where message_id='30'");
  const root = mkdtempSync(join(tmpdir(), 'recall-history-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const api = join(root, 'collectorapi.test');
  execFileSync('go', ['test', '-c', '-o', api, './collectorapi']);
  const credential = randomUUID();
  await updated.accounts.updateAccountCookies('test', [
    { name: 'fixture', value: credential, domain: '.weibo.com', path: '/', secure: true, expires: -1 },
  ]);
  const requests: string[] = [];
  const upstream = createServer((req, res) => {
    if (req.headers.cookie !== 'fixture=' + credential) return res.writeHead(401).end();
    const u = new URL(req.url!, 'http://fixture.invalid');
    if (u.pathname.endsWith('query_primary_info.json'))
      return res.end(JSON.stringify({ profile: { id: '91001' } }));
    if (u.pathname.endsWith('query_messages.json') && u.searchParams.get('id') === '7') {
      const cursor = u.searchParams.get('max_mid')!;
      requests.push(cursor);
      return res.end(
        JSON.stringify({ result: true, messages: cursor === '0' ? [original('30'), original('31')] : [] }),
      );
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const addr = upstream.address();
  assert.ok(addr && typeof addr === 'object');
  const run = await promisify(execFile)(
    process.execPath,
    [
      '--import',
      'tsx',
      'src/tools/history-crawl.ts',
      '--account',
      'test',
      '--group',
      '7',
      '--min-delay',
      '0.01',
      '--max-delay',
      '0.01',
    ],
    {
      timeout: 30000,
      env: {
        ...process.env,
        WEIBO_CHAT_CONFIG: 'config.example.yaml',
        WEIBO_CHAT_DB_URL: p.options.connectionString,
        WEIBO_COLLECTOR_API: api,
        WEIBOGROUP_TEST_UPSTREAM: '127.0.0.1:' + addr.port,
        LOG_DIR: root,
        LOG_LEVEL: 'silent',
        SERVICE_NAME: 'history-crawler',
      },
    },
  );
  assert.match(run.stdout, /"outcome":"exhausted"/);
  assert.deepEqual(requests, ['0', '30', '30']);
  consume();
  assert.equal((await p.query('select count(*)::int n from push_jobs')).rows[0].n, 0);
  assert.equal(
    (await p.query("select alert_eligible from messages where message_id='30'")).rows[0].alert_eligible,
    0,
  );
  await assert.rejects(
    persistMessagesAtomically(updated, group, [original('30')], fidQueue, 'latest-poll', async () => {
      consume();
      throw new Error('rollback promotion');
    }),
    /rollback promotion/,
  );
  assert.deepEqual(
    (
      await p.query(
        "select status,payload_json::json->>'content' body from alert_events where message_id='30'",
      )
    ).rows,
    [{ status: 'awaiting-original', body: notice }],
  );
  for (let i = 0; i < 2; i++)
    await pollLatest(
      updated,
      new ScriptedWeiboGateway([{ messages: [original('30'), original('31')] }]),
      loadConfig('config.example.yaml'),
      createPublisherStub(),
      group,
      'timer',
      fidQueue,
      log,
    );
  assert.deepEqual((await p.query("select source,status from alert_events where message_id='30'")).rows, [
    { source: 'latest-poll', status: 'pending' },
  ]);
  assert.equal(
    (await p.query("select alert_eligible from messages where message_id='31'")).rows[0].alert_eligible,
    0,
  );
  consume();
  consume();
  assert.deepEqual((await p.query('select message_id,rule_id,sender_uid,message_time from rule_hits')).rows, [
    { message_id: '30', rule_id: rule.id, sender_uid: '42', message_time: 1711111111 },
  ]);
  assert.deepEqual(
    (
      await p.query(
        "select alert_json::json->>'messageId' mid,alert_json::json->>'content' body from push_jobs",
      )
    ).rows,
    [{ mid: '30', body: 'original origin_keyword' }],
  );
});

for (const historic of [false, true]) {
  test(`release only definitely undelivered recall destinations and retain delivery audit (${historic ? 'shipped 0085' : '0084'})`, async (t) => {
    const db = await oldDb(t, 84),
      p = poolOf(db),
      consume = matcherPass(t, db);
    const rule = await monitorRule(db, ['撤回', 'origin_keyword'], [], [...INGEST_SOURCES]);
    // These fixture channels were configured before the first event.
    await p.query('update notification_channels set created_at=1,updated_at=1');
    const scenarios: Record<string, string[]> = {
      '40': ['dead'],
      '41': ['limited'],
      '42': ['sent'],
      '43': ['timeout'],
      '44': ['in-flight'],
      '45': ['timeout', 'dead'],
      '46': [], // indistinguishable from a reclaimed job returned to queued
    };
    for (const mid of [...Object.keys(scenarios), '47']) await legacy(db, mid);
    // The legacy matcher rejects an empty event before creating any delivery.
    await p.query("update alert_events set payload_json=$1 where message_id='47'", [
      JSON.stringify({ ...wrong, content: '' }),
    ]);
    consume();
    const jobs = (await p.query("select id,alert_json::json->>'messageId' mid from push_jobs")).rows;
    assert.equal(jobs.length, 7);
    deliverResults(t, db, Object.fromEntries(jobs.map((j) => [j.id, scenarios[j.mid]])));
    if (historic) {
      await migrateTestDatabaseThrough(p, 85, 'c0fd9d9');
      consume();
    }
    const updated = await upgrade(t, db);
    consume();
    consume();
    const oldJobs = (
      await p.query(
        "select id,rule_id,rule_hit_ids,alert_event_id,recall_repair as audit,alert_json::json->>'messageId' mid,alert_json::json->>'content' body from push_jobs where recall_repair is not null and alert_json::json->>'content'=$1 order by mid",
        [notice],
      )
    ).rows;
    assert.equal(oldJobs.length, 7);
    for (const j of oldJobs) {
      assert.equal(j.body, notice);
      assert.equal(j.rule_id, rule.id);
      assert.equal(j.audit.outcome, j.mid === '42' ? 'delivered' : 'unknown');
      const holders = await p.query(
        'select status from push_jobs where alert_event_id=$1 and destination_id=(select destination_id from push_jobs where id=$2)',
        [j.audit.eventId, j.id],
      );
      assert.deepEqual(holders.rows, [{ status: j.mid === '42' ? 'sent' : 'cancelled' }]);
      assert.ok(j.audit.eventId);
      assert.deepEqual(j.rule_hit_ids, [], 'archived hit IDs live in the audit snapshot');
      if (!historic || ['40', '42', '44', '45'].includes(j.mid)) {
        assert.ok(j.audit.ruleHitIds.length > 0);
        assert.equal(j.audit.ruleHits[0].matched_keyword, '撤回');
      }
      if (j.mid === '41') assert.equal(j.audit.allFailures429, true);
      if (j.mid === '45') assert.equal(j.audit.allFailures429, false);
    }
    const active = (
      await p.query("select rule_id,alert_json::jsonb alert from push_jobs where status='queued' order by id")
    ).rows;
    assert.deepEqual(active.map((j) => j.alert.messageId).sort(), ['47']);
    for (const j of active) {
      assert.equal(j.rule_id, rule.id);
      assert.equal(j.alert.senderName, 'Author');
      assert.equal(j.alert.messageTime, 1711111111);
      assert.equal(j.alert.content, 'original origin_keyword');
      assert.deepEqual(j.alert.matchedKeywords, ['origin_keyword']);
    }
    assert.equal(
      (await p.query("select count(*)::int n from rule_hits where matched_keyword='origin_keyword'")).rows[0]
        .n,
      8,
    );
    const countBeforeReplay = (await p.query('select count(*)::int n from push_jobs')).rows[0].n;
    for (const id of Object.keys(scenarios))
      await persistMessagesAtomically(updated, group, [original(id)], fidQueue, 'realtime');
    consume();
    assert.equal((await p.query('select count(*)::int n from push_jobs')).rows[0].n, countBeforeReplay);
  });
}

test('eleven target misses plus one timeout survive restart and a later exact page acknowledges the original', async (t) => {
  const db = await oldDb(t, 85, true),
    p = poolOf(db);
  const hint = { sub_type: 321, info: { gid: '7', id: '20' } };
  // A previously held targeted row is ambiguous in 0085. Reopen it once;
  // a held non-targeted failure remains parked.
  await db.webimInbox.stage('test', [hint, { sub_type: 321, info: { gid: '7' } }]);
  await p.query('update webim_inbox set attempts=12,next_at=1');
  const fresh = await upgrade(t, db);
  async function turn(conn: ChatDatabase, steps: ConstructorParameters<typeof ScriptedWeiboGateway>[0]) {
    await p.query('update webim_inbox set next_at=1 where attempts<12');
    const before = (await p.query('select id from webim_inbox where attempts<12')).rows[0];
    assert.ok(before);
    const gateway = new ScriptedWeiboGateway(steps);
    let stop = false;
    const end = Date.now() + 4000;
    await consumePush(
      {
        next: async () => {
          while (Date.now() < end) {
            const [row] = (await p.query('select next_at from webim_inbox where id=$1', [before.id])).rows;
            if (!row || row.next_at !== 1) {
              stop = true;
              break;
            }
            await delay(10);
          }
          return {};
        },
      } as never,
      { has: () => true, trigger: async () => {} } as never,
      new AccountSessionGovernor({ mode: 'observe' }),
      (_gid, event) => persistPublication(conn, createPublisherStub(), gateway, group, fidQueue, event),
      () => stop || Date.now() >= end,
      () => {},
      log,
      conn.webimInbox,
      'test',
    );
    assert.ok(stop);
    return p
      .query('select attempts,target_misses from webim_inbox where id=$1', [before.id])
      .then((r) => r.rows[0]);
  }
  for (let i = 1; i <= 11; i++) {
    assert.deepEqual(await turn(fresh, [{ messages: [original('19')] }]), { attempts: 0, target_misses: i });
  }
  assert.deepEqual(await turn(fresh, [new WeiboApiError('fixture timeout', 'timeout')]), {
    attempts: 1,
    target_misses: 11,
  });
  const restored = new ChatDatabase(new Pool({ connectionString: p.options.connectionString, max: 2 }));
  t.after(() => restored.close());
  assert.equal(await turn(restored, [{ messages: [original('20')] }]), undefined);
  assert.deepEqual((await p.query('select message_id,content from messages')).rows, [
    { message_id: '20', content: original('20').content },
  ]);
  assert.equal((await p.query('select count(*)::int n from alert_events')).rows[0].n, 1);
  assert.deepEqual((await p.query('select attempts,target_misses from webim_inbox')).rows, [
    { attempts: 12, target_misses: 0 },
  ]);
  // A valid miss clears earlier consecutive errors. Twelve subsequent
  // actual exceptions still park the hint under the normal operator fence.
  await restored.webimInbox.stage('test', [{ sub_type: 321, info: { gid: '7', id: '21' } }]);
  const timeout = () => new WeiboApiError('fixture timeout', 'timeout');
  assert.deepEqual(await turn(restored, [timeout()]), { attempts: 1, target_misses: 0 });
  assert.deepEqual(await turn(restored, [{ messages: [original('19')] }]), { attempts: 0, target_misses: 1 });
  for (let n = 1; n <= 12; n++)
    assert.deepEqual(await turn(restored, [timeout()]), { attempts: n, target_misses: 1 });
  assert.equal(await restored.webimInbox.next('test'), undefined);
});

test(
  'the deployed revision’s 0082 schema upgrades through the production Go matcher entry point',
  { timeout: 45000 },
  async (t) => {
    const old = await oldDb(t, 82),
      p = poolOf(old);
    assert.equal((await p.query('select count(*)::int n from __drizzle_migrations')).rows[0].n, 83);
    assert.equal(
      createHash('sha256')
        .update(readFileSync('src/testing/fixtures/0085_webim_delivery_c0fd9d9.sql'))
        .digest('hex'),
      '82be5ac6dddbddaccdd6e5c551ba0d8c7499044999659f520699e9a11e27c9df',
    );
    const dir = mkdtempSync(join(tmpdir(), 'matcher-0082-'));
    t.after(() => rmSync(dir, { force: true, recursive: true }));
    const bin = join(dir, 'matcher');
    execFileSync('go', ['build', '-o', bin, './matcher']);
    const child = spawn(bin, [], {
      env: {
        ...process.env,
        WEIBO_CHAT_CONFIG: '',
        WEIBOGROUP_LAZYCAT_MATCHER: '',
        WEIBO_CHAT_DB_URL: p.options.connectionString,
        LOG_DIR: dir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
    let started = false;
    child.stdout.on('data', (data) => {
      if (String(data).includes('matcher starting')) started = true;
    });
    child.stderr.resume();
    try {
      const deadline = Date.now() + 20000;
      while (!started && child.exitCode === null && Date.now() < deadline) await delay(25);
      assert.ok(started);
      assert.equal((await p.query('select count(*)::int n from __drizzle_migrations')).rows[0].n, 90);
      assert.equal(
        (
          await p.query(
            "select count(*)::int n from information_schema.columns where table_schema=current_schema() and ((table_name='push_jobs' and column_name='recall_repair') or (table_name='webim_inbox' and column_name='target_misses'))",
          )
        ).rows[0].n,
        2,
      );
      assert.equal((await p.query('select count(*)::int n from accounts')).rows[0].n, 1);
    } finally {
      child.kill('SIGTERM');
      assert.equal(await closed, 0);
    }
  },
);
