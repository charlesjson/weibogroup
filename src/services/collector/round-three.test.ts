import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import pino from 'pino';
import { ChatDatabase } from '../../db/index.js';
import { BOOTSTRAP_OWNER_ID as owner } from '../../db/ownership.js';
import {
  createTestDatabase,
  createTestDatabaseThrough,
  createTestNotificationChannel,
} from '../../db/testing.js';
import { loadConfig } from '../../config.js';
import { createPublisherStub, ScriptedWeiboGateway } from '../../testing/fake-weibo.js';
import { AccountSessionGovernor } from './governor.js';
import { createLatestScheduler } from './latest-scheduler.js';
import { pollLatest, persistMessagesAtomically } from './messages.js';
import { consumePush, persistPublication } from './webim-stream.js';

const group = { accountId: 'fixture', id: '7', name: 'Group' };
const original = (id: string) => ({
  gid: '7',
  id,
  time: 1711111111,
  from_uid: '42',
  from_user: { id: '42', screen_name: 'Author' },
  type: 321,
  media_type: 1,
  fids: ['996'],
  content: 'original origin_keyword',
});
const recall = (id: string | number, target: string | number, type?: number) => ({
  sub_type: 331,
  info: { gid: '7', id, ids: [target], type, time: 1711119999, content: '某人撤回了一条消息' },
});
const payload = {
  content: 'original origin_keyword',
  senderUid: '42',
  senderName: 'Author',
  messageTime: 1711111111,
  groupName: 'Group',
};
const log = pino({ level: 'silent' });
const config = loadConfig('config.example.yaml');
const fidQueue = { enqueue() {}, async drain() {} };
const poolOf = (db: ChatDatabase) =>
  (db as unknown as { pool: Pool & { options: { connectionString: string } } }).pool;
async function fixture(t: TestContext) {
  const db = await createTestDatabase({ poolMax: 5 });
  t.after(() => db.close());
  await db.accounts.upsertAccount({ accountId: group.accountId, ownerUserId: owner, profileDir: '/fixture' });
  await db.groups.upsertGroup(group.accountId, group.id, group.name);
  return db;
}
function reopen(t: TestContext, db: ChatDatabase) {
  const next = new ChatDatabase(new Pool({ connectionString: poolOf(db).options.connectionString, max: 3 }));
  t.after(() => next.close());
  return next;
}
const save = (db: ChatDatabase, event: Record<string, unknown>) =>
  persistPublication(db, createPublisherStub(), new ScriptedWeiboGateway(), group, fidQueue, event);
const alerts = async (db: ChatDatabase, id: string) =>
  (
    await poolOf(db).query('select payload_json::jsonb as payload from alert_events where message_id=$1', [
      id,
    ])
  ).rows.map((r) => r.payload);

function matcherPass(t: TestContext, db: ChatDatabase) {
  const dir = mkdtempSync(join(tmpdir(), 'collector-matcher-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'matcher.test');
  execFileSync('go', ['test', '-c', '-o', bin, './matcher']);
  return () =>
    execFileSync(bin, ['-test.run=^TestCollectorMatcherPass$'], {
      env: { ...process.env, COLLECTOR_FIXTURE_SCHEMA_URL: poolOf(db).options.connectionString },
    });
}

async function monitorRule(db: ChatDatabase, keyword = 'origin_keyword', sourceSenderUids = ['42']) {
  const channelConfigId = await createTestNotificationChannel(db, 'telegram', 'matcher-fixture');
  const { id: targetId } = await db.targets.upsertTarget({
    ownerUserId: owner,
    platform: 'telegram',
    channelConfigId,
    chatId: 'fixture-chat',
  });
  return db.rules.createRule({
    ownerUserId: owner,
    platform: 'telegram',
    channelConfigId,
    targetId,
    keywords: [keyword],
    sourceSenderUids,
  });
}

test('matcher before the original, restart, concurrent replay and original-first control', async (t) => {
  const db = await fixture(t);
  const consume = matcherPass(t, db);
  const rule = await monitorRule(db);
  const notice = recall('20', '20', 344);
  await save(db, notice);
  consume();
  assert.deepEqual(await alerts(db, '20'), []);
  // Abort after writing the original and outbox but before committing either.
  await assert.rejects(
    persistMessagesAtomically(db, group, [original('20')], fidQueue, 'realtime', async () => {
      consume();
      assert.deepEqual(await alerts(db, '20'), []);
      throw new Error('fixture rollback');
    }),
    /fixture rollback/,
  );
  assert.deepEqual(
    (
      await poolOf(db).query(
        "select recall_placeholder,alert_eligible,content from messages where message_id='20'",
      )
    ).rows,
    [{ recall_placeholder: 1, alert_eligible: 0, content: notice.info.content }],
  );
  assert.deepEqual(await alerts(db, '20'), []);
  const resumed = reopen(t, db);
  const send = (id: string) => save(resumed, { sub_type: 321, info: original(id) });
  await Promise.all([send('20'), save(db, notice), send('20')]);
  await send('21');
  await save(db, recall('21', '21', 344));
  consume();
  for (const id of ['20', '21']) {
    await send(id);
    await save(db, recall(id, id, 344));
    assert.deepEqual(await alerts(db, id), [payload]);
  }
  consume();
  const hits = (
    await poolOf(db).query(
      'select rule_id,message_id,matched_keyword,message_time,sender_uid,sender_name from rule_hits order by message_id',
    )
  ).rows;
  assert.deepEqual(
    hits,
    ['20', '21'].map((message_id) => ({
      rule_id: rule.id,
      message_id,
      matched_keyword: 'origin_keyword',
      message_time: 1711111111,
      sender_uid: '42',
      sender_name: 'Author',
    })),
  );
  const jobs = (await poolOf(db).query('select alert_json::jsonb as alert from push_jobs order by id')).rows;
  assert.deepEqual(
    jobs.map(({ alert }) => [
      alert.messageId,
      alert.content,
      alert.senderName,
      alert.messageTime,
      alert.matchedKeywords,
    ]),
    ['20', '21'].map((id) => [id, payload.content, 'Author', 1711111111, ['origin_keyword']]),
  );
});

test('331 explicit targets distinguish a rewritten slot from a separate notice even without info.type', async (t) => {
  const db = await fixture(t);
  let n = 22;
  for (const same of [true, false])
    for (const first of [true, false])
      for (const type of [undefined, 344]) {
        const id = String(n++),
          eventId = same ? id : String(n++);
        const notice = recall(Number(eventId), Number(id), type);
        const msg = { sub_type: 321, info: original(id) };
        for (const e of [...(first ? [notice, msg] : [msg, notice]), notice, msg]) await save(db, e);
        const row = (
          await poolOf(db).query(
            'select sender_uid,sender_name,message_time,content,is_recalled,recall_placeholder,raw_json from messages where message_id=$1',
            [id],
          )
        ).rows[0];
        assert.deepEqual(row, {
          sender_uid: '42',
          sender_name: 'Author',
          message_time: 1711111111,
          content: payload.content,
          is_recalled: 1,
          recall_placeholder: 0,
          raw_json: original(id),
        });
        assert.deepEqual(
          (
            await poolOf(db).query('select asset_type,asset_key from message_assets where message_id=$1', [
              id,
            ])
          ).rows,
          [{ asset_type: 'fid', asset_key: '996' }],
        );
        assert.deepEqual(await alerts(db, id), [payload]);
        if (!same) {
          assert.deepEqual(
            (
              await poolOf(db).query(
                'select content,is_recalled,recall_placeholder from messages where message_id=$1',
                [eventId],
              )
            ).rows,
            [{ content: notice.info.content, is_recalled: 0, recall_placeholder: 0 }],
          );
          assert.deepEqual(await alerts(db, eventId), [
            {
              ...payload,
              content: notice.info.content,
              senderUid: '',
              senderName: '',
              messageTime: 1711119999,
            },
          ]);
        }
      }
});

test('a REST page containing both versions of one MID emits only the original', async (t) => {
  const db = await fixture(t);
  for (const id of ['51', '52']) {
    const notice = recall(id, id, 344).info;
    const page = id === '51' ? [notice, original(id)] : [original(id), notice];
    await persistMessagesAtomically(db, group, page, fidQueue, 'latest-poll');
    assert.deepEqual(await alerts(db, id), [payload]);
    assert.deepEqual(
      (
        await poolOf(db).query('select content,sender_uid,is_recalled from messages where message_id=$1', [
          id,
        ])
      ).rows,
      [{ content: payload.content, sender_uid: '42', is_recalled: 1 }],
    );
  }
});

test('target missed by exact read and latest stays durable until visible after restart', async (t) => {
  const db = await fixture(t);
  const hint = { sub_type: 321, info: { gid: '7', id: '20' } };
  const publisher = createPublisherStub();
  async function drain(conn: ChatDatabase, gateway: ScriptedWeiboGateway) {
    const scheduler = createLatestScheduler(conn, gateway, config, publisher, fidQueue, group.accountId, log);
    await scheduler.refreshGroups();
    const state = async () =>
      (await poolOf(conn).query('select id,attempts,next_at from webim_inbox order by id')).rows;
    const before = await state();
    assert.equal(before.length, 1);
    let stop = false;
    const until = Date.now() + 5000;
    await consumePush(
      {
        next: async () => {
          while (Date.now() < until) {
            const [row] = await state();
            if (!row || row.attempts !== before[0].attempts || row.next_at !== before[0].next_at) {
              stop = true;
              break;
            }
            await delay(10);
          }
          return {};
        },
      } as never,
      scheduler,
      new AccountSessionGovernor({ mode: 'observe' }),
      (_gid, e) => persistPublication(conn, publisher, gateway, group, fidQueue, e),
      () => stop || Date.now() >= until,
      () => {},
      log,
      conn.webimInbox,
      group.accountId,
    );
    assert.ok(stop);
  }
  await db.webimInbox.stage(group.accountId, [hint, hint]);
  // The visible REST interval already straddles 20, but that individual MID
  // has never been returned. Coverage cannot acknowledge the hint either.
  await pollLatest(
    db,
    new ScriptedWeiboGateway([{ messages: [original('18'), original('22')] }]),
    config,
    publisher,
    group,
    'timer',
    fidQueue,
    log,
  );
  const [coverage] = await db.groups.listSessions(group.accountId, group.id);
  assert.deepEqual([coverage.sessionOldest, coverage.sessionNewest], ['18', '22']);
  const first = new ScriptedWeiboGateway([
    { messages: [original('19')] },
    { messages: [original('99'), original('100')] },
  ]);
  await drain(db, first);
  assert.deepEqual(
    first.requests.map((r) => r.maxMid),
    ['21', '0'],
  );
  const queued = () => poolOf(db).query('select id, attempts,next_at,payload from webim_inbox');
  const [pending] = (await queued()).rows;
  assert.deepEqual(JSON.parse(pending?.payload ?? 'null'), hint);
  assert.equal(pending.attempts, 1);
  assert.deepEqual(
    (await poolOf(db).query('select message_id,content from messages order by message_id')).rows,
    [
      { message_id: '100', content: payload.content },
      { message_id: '18', content: payload.content },
      { message_id: '22', content: payload.content },
      { message_id: '99', content: payload.content },
    ],
  );
  assert.equal(await db.webimInbox.stage(group.accountId, [hint]), 0);
  assert.equal(await db.webimInbox.next(group.accountId), undefined);
  const resumed = reopen(t, db);
  await poolOf(db).query('update webim_inbox set next_at=1');
  // After many misses the target remains scheduled, with no latest-page
  // refresh or work before its durable backoff expires.
  await poolOf(db).query('update webim_inbox set attempts=11');
  const late = new ScriptedWeiboGateway([{ messages: [original('19')] }]);
  await drain(resumed, late);
  assert.deepEqual(
    late.requests.map((r) => r.maxMid),
    ['21'],
  );
  const [backoff] = (await queued()).rows;
  assert.equal(backoff.id, pending.id);
  assert.ok(backoff.next_at >= (await db.groups.currentEpoch()) + 1000);
  assert.equal(await resumed.webimInbox.next(group.accountId), undefined);
  await poolOf(db).query('update webim_inbox set next_at=1');
  const retry = new ScriptedWeiboGateway([{ messages: [original('20')] }]);
  await drain(resumed, retry);
  assert.deepEqual(
    retry.requests.map((r) => r.maxMid),
    ['21'],
  );
  assert.deepEqual(await alerts(resumed, '20'), [payload]);
  assert.deepEqual((await queued()).rows, []);
  await resumed.webimInbox.stage(group.accountId, [hint, hint]);
  const replay = new ScriptedWeiboGateway();
  await drain(resumed, replay);
  assert.deepEqual(replay.requests, []);
  assert.deepEqual(await alerts(resumed, '20'), [payload]);
  const signal = { sub_type: 321, info: { gid: '7' } };
  await db.webimInbox.stage(group.accountId, [signal]);
  const refresh = new ScriptedWeiboGateway([{ messages: [original('101')] }]);
  await drain(resumed, refresh);
  assert.deepEqual(
    refresh.requests.map((r) => r.maxMid),
    ['0'],
  );
  assert.deepEqual(await alerts(resumed, '101'), [payload]);
  assert.deepEqual((await queued()).rows, []);
});

test('an image caption URL cannot prevent later push FID enrichment', async (t) => {
  const db = await fixture(t);
  const publisher = createPublisherStub();
  const partial = { ...original('23'), content: '图片说明 https://example.org/page', fids: undefined };
  const gateway = new ScriptedWeiboGateway([{ messages: [] }]);
  for (const info of [partial, { ...partial, fids: ['996'] }, { ...partial, fids: ['996'] }])
    await persistPublication(db, publisher, gateway, group, fidQueue, { sub_type: 321, info });
  assert.deepEqual(
    (
      await poolOf(db).query(
        "select asset_type,asset_key from message_assets where message_id='23' order by asset_type",
      )
    ).rows,
    [
      { asset_type: 'content_url', asset_key: 'https://example.org/page' },
      { asset_type: 'fid', asset_key: '996' },
    ],
  );
  const saved = await poolOf(db).query(
    "select content,media_type,raw_json->'fids' as fids from messages where message_id='23'",
  );
  assert.deepEqual(saved.rows, [{ content: partial.content, media_type: 1, fids: ['996'] }]);
  assert.deepEqual(await alerts(db, '23'), [{ ...payload, content: partial.content }]);
  assert.equal(publisher.groupUpdates.length, 1);
  const canonical = { ...partial, id: '24', content: 'archived caption' };
  await pollLatest(
    db,
    new ScriptedWeiboGateway([{ messages: [canonical] }]),
    config,
    publisher,
    group,
    'timer',
    fidQueue,
    log,
  );
  assert.deepEqual(await db.messages.publicationState(group.accountId, group.id, '24'), {
    mediaType: 1,
    hasImage: false,
  });
  for (let i = 0; i < 2; i++)
    await persistPublication(db, publisher, gateway, group, fidQueue, {
      sub_type: 321,
      info: { ...partial, id: '24', fids: ['997'] },
    });
  const row = await poolOf(db).query(
    "select m.content,a.asset_type,a.asset_key from messages m join message_assets a using (account_id,group_id,message_id) where message_id='24'",
  );
  assert.deepEqual(row.rows, [{ content: 'archived caption', asset_type: 'fid', asset_key: '997' }]);
  assert.deepEqual(await alerts(db, '24'), [{ ...payload, content: 'archived caption' }]);
  assert.equal(publisher.groupUpdates.length, 2);
});

test('due and new work both advance under sustained same-group traffic across restarts', async (t) => {
  const db = await fixture(t);
  const fresh = (n: number, gid = '7') => ({ sub_type: 321, info: { ...original(String(n)), gid } });
  await db.webimInbox.stage(group.accountId, [fresh(1)]);
  const [old] = (await poolOf(db).query('select id from webim_inbox')).rows;
  await db.webimInbox.defer(group.accountId, old.id, 0);
  await poolOf(db).query('update webim_inbox set next_at=1');
  await db.groups.upsertGroup(group.accountId, '8', 'second');
  const turns: Record<string, string[]> = { '7': [], '8': [] };
  for (let i = 2; i <= 13; i++) {
    const conn = i % 2 === 0 ? db : reopen(t, db);
    await conn.webimInbox.stage(group.accountId, [fresh(i), fresh(100 + i, '8')]);
    const row = await conn.webimInbox.next(group.accountId);
    assert.ok(row);
    const id = String((row.payload.info as { id: string }).id);
    turns[row.groupId].push(id);
    if (id === '1') {
      await conn.webimInbox.defer(group.accountId, row.id, row.attempts);
      await poolOf(db).query('update webim_inbox set next_at=1 where id=$1', [row.id]);
    } else {
      await persistPublication(
        conn,
        createPublisherStub(),
        new ScriptedWeiboGateway(),
        { ...group, id: row.groupId },
        fidQueue,
        row.payload,
      );
      await conn.webimInbox.acknowledge(group.accountId, row.id);
    }
  }
  assert.equal(turns['7'].length, 6);
  assert.equal(turns['8'].length, 6);
  for (let n = 0; n < 6; n += 2)
    assert.equal(turns['7'].slice(n, n + 2).filter((id) => id === '1').length, 1);
  assert.deepEqual(
    turns['7'].filter((id) => id !== '1'),
    ['2', '3', '4'],
  );
  assert.deepEqual(turns['8'], ['102', '103', '104', '105', '106', '107']);
  assert.deepEqual(await alerts(db, '2'), [payload]);
  assert.deepEqual(await alerts(db, '102'), [payload]);
  assert.deepEqual((await poolOf(db).query('select attempts from webim_inbox where id=$1', [old.id])).rows, [
    { attempts: 4 },
  ]);
  // Once the upstream recovers, event 1 must actually be committed despite
  // the still-queued fresh events. At most one other turn per ready group.
  const resumed = reopen(t, db);
  for (let turn = 0; turn < 4; turn++) {
    await resumed.webimInbox.stage(group.accountId, [fresh(200 + turn)]);
    const row = await resumed.webimInbox.next(group.accountId);
    assert.ok(row);
    await persistPublication(
      resumed,
      createPublisherStub(),
      new ScriptedWeiboGateway(),
      { ...group, id: row.groupId },
      fidQueue,
      row.payload,
    );
    await resumed.webimInbox.acknowledge(group.accountId, row.id);
    if (row.id === String(old.id)) break;
  }
  assert.deepEqual(await alerts(db, '1'), [payload]);
});

test('0084 consumed and leased notice slots recover on upgrade, including already-restored originals', async (t) => {
  const old = await createTestDatabaseThrough(84);
  t.after(() => old.close());
  const pool = poolOf(old);
  await old.accounts.upsertAccount({
    accountId: group.accountId,
    ownerUserId: owner,
    profileDir: '/fixture',
  });
  // Insert the legacy rows using the 0084 column set.
  await pool.query("insert into groups(account_id,group_id,name,updated_at) values('fixture','7','Group',1)");
  const originRule = await monitorRule(old);
  await monitorRule(old, '撤回', []);
  const consume = matcherPass(t, old);
  const bad = {
    ...payload,
    content: '某人撤回了一条消息',
    senderUid: '',
    senderName: '',
    messageTime: 1711119999,
  };
  for (const [id, type, placeholder] of [
    ['20', 344, 1],
    ['21', 321, 0],
    ['22', 331, 0],
  ] as const) {
    const raw = type === 321 ? original(id) : { ...recall(id, id, type).info };
    await pool.query(
      `insert into messages(account_id,group_id,message_id,message_time,sender_uid,sender_name,content,message_type,media_type,
      source,alert_eligible,is_recalled,recall_placeholder,raw_json,inserted_at,updated_at)
      values ('fixture','7',$1,$2,$3,$4,$5,$6,$7,'realtime',1,1,$8,$9,1,1)`,
      [
        id,
        raw.time,
        type === 321 ? '42' : null,
        type === 321 ? 'Author' : null,
        raw.content,
        type,
        type === 321 ? 1 : 0,
        placeholder,
        JSON.stringify(raw),
      ],
    );
    await old.alerts.insertAlertEvent({
      accountId: group.accountId,
      groupId: group.id,
      messageId: id,
      source: 'realtime',
      payloadJson: JSON.stringify(bad),
    });
  }
  consume();
  await pool.query("update alert_events set status='processing',claimed_at=1 where message_id='22'");
  const upgraded = await ChatDatabase.open(pool.options.connectionString);
  t.after(() => upgraded.close());
  consume();
  assert.deepEqual(
    (await pool.query('select message_id,status from alert_events order by message_id')).rows,
    [
      { message_id: '20', status: 'awaiting-original' },
      { message_id: '21', status: 'done' },
      { message_id: '22', status: 'awaiting-original' },
    ],
  );
  for (const id of ['20', '22']) await save(upgraded, { sub_type: 321, info: original(id) });
  consume();
  for (const id of ['20', '21', '22']) assert.deepEqual(await alerts(upgraded, id), [payload]);
  const hits = await pool.query(
    'select rule_id,message_id,matched_keyword,sender_uid,message_time from rule_hits order by message_id',
  );
  assert.deepEqual(
    hits.rows,
    ['20', '21', '22'].map((message_id) => ({
      rule_id: originRule.id,
      message_id,
      matched_keyword: 'origin_keyword',
      sender_uid: '42',
      message_time: 1711111111,
    })),
  );
  const activeJobs = (
    await pool.query(
      "select rule_id,alert_json::json->>'messageId' as mid,alert_json::json->>'content' as body from push_jobs where status='queued' order by mid",
    )
  ).rows;
  assert.deepEqual(
    activeJobs,
    ['20', '21', '22'].map((mid) => ({ rule_id: originRule.id, mid, body: payload.content })),
  );
  assert.equal(
    (await pool.query("select count(*)::int n from push_jobs where status='cancelled'")).rows[0].n,
    3,
  );
});
