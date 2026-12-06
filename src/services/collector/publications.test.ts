import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { Pool } from 'pg';
import { ChatDatabase } from '../../db/index.js';
import pino from 'pino';
import { createTestDatabase } from '../../db/testing.js';
import { BOOTSTRAP_OWNER_ID as owner } from '../../db/ownership.js';
import { createPublisherStub, rawWeiboMessage, ScriptedWeiboGateway } from '../../testing/fake-weibo.js';
import { assertQueryMessagesResult, WeiboApiError, type WeiboMessage } from '../../weibo/api.js';
import { normalizeMessage } from '../../weibo/normalizer.js';
import { persistPublication, pushMessage, consumePush } from './webim-stream.js';
import { pollLatest } from './messages.js';
import { runHistoryJobQuantum } from './history.js';
import { AccountSessionGovernor } from './governor.js';
import { withProbeSession } from '../../tools/probe-history.js';
import { createAccountSupervisor, workerRestartDelay } from './supervisor.js';

const log = pino({ level: 'silent' });
const fidQueue = { enqueue() {}, async drain() {} };
const config = { queryCount: 3 } as Parameters<typeof pollLatest>[2];
const publisher = createPublisherStub();
const account = {
  id: '1001',
  configId: 'immutable',
  ownerUserId: owner,
  profileDir: '/unused',
  enabled: true,
  label: 'test',
};
const group = { accountId: account.id, id: '7', name: 'group' };
const info = (id: string) => ({ ...rawWeiboMessage(id, 15000), gid: group.id, type: 321, media_type: 0 });
const gateway = (...ids: string[]) => new ScriptedWeiboGateway([{ messages: ids.map(info) }]);

test('manual, deep, initial and CLI history resume only from REST coverage after older push or a restart', async (t) => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  await db.accounts.upsertAccount({
    accountId: account.id,
    ownerUserId: owner,
    profileDir: account.profileDir,
    configId: account.configId,
  });
  await db.groups.upsertGroup(account.id, group.id, group.name);
  // The isolated publication arrives before the first page.
  const push = () =>
    persistPublication(db, publisher, gateway(), group, fidQueue, { sub_type: 321, info: info('20') });
  await push();
  assert.equal(await db.groups.historyCursor(account.id, group.id), '0');
  await pollLatest(db, gateway('90', '91', '92'), config, publisher, group, 'timer', fidQueue, log);
  await push();
  assert.equal(await db.groups.historyCursor(account.id, group.id), '90');
  const pool = (db as unknown as { pool: Pool }).pool;
  const url = (pool as unknown as { options: { connectionString: string } }).options.connectionString;
  const status = execFileSync(
    process.execPath,
    ['--import', 'tsx', 'src/tools/history-crawl.ts', '--dry-run'],
    {
      env: {
        ...process.env,
        LOG_LEVEL: 'silent',
        WEIBO_CHAT_CONFIG: 'config.example.yaml',
        WEIBO_CHAT_DB_URL: url,
      },
      encoding: 'utf8',
    },
  );
  assert.match(status, /Cursor\s*:\s*90\b/);
  const manual = await db.groups.enqueueHistoryJob(account.id, group.id, 3, 1);
  const deep = await db.groups.enqueueBackfillJob(account.id, group.id, { requestCount: 3 });
  const initial = await db.groups.enqueueInitialBackfillJob(account.id, group.id, {
    requestCount: 3,
    requestedPages: 1,
  });
  assert.deepEqual([manual.cursorMid, deep.cursorMid, initial.cursorMid], ['90', '90', '90']);
  // An active job from the previous version still carries the wrong old MID.
  await pool.query('update history_jobs set cursor_mid=$1', ['20']);
  const source = gateway('87', '88', '89');
  await runHistoryJobQuantum({ db, gateway: source, publisher, account, fidQueue, owner: 'worker', log });
  assert.equal(source.requests[0]?.maxMid, '90');
  assert.equal(await db.groups.historyCursor(account.id, group.id), '87');
  assert.equal(await db.messages.countMessages({ accountId: account.id, groupId: group.id }), 7);
});

test('bad middle row rolls back the entire page; an empty success only refreshes the poll timestamp', async (t) => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  await db.accounts.upsertAccount({ accountId: account.id, ownerUserId: owner, profileDir: '/empty' });
  await db.groups.upsertGroup(account.id, group.id, group.name);
  const poll = (g: ScriptedWeiboGateway) =>
    pollLatest(db, g, config, publisher, group, 'timer', fidQueue, log);
  await poll(gateway());
  assert.ok((await db.groups.getState(account.id, group.id)).lastPollAt);
  assert.equal((await db.groups.listSessions(account.id, group.id)).length, 0);
  const broken = { messages: [info('90'), { ...info('91'), content: {} }, info('92')] };
  assert.throws(() => assertQueryMessagesResult(group.id, broken), WeiboApiError);
  await assert.rejects(poll(new ScriptedWeiboGateway([broken as { messages: WeiboMessage[] }])), /normalize/);
  assert.equal(await db.messages.countMessages({ accountId: account.id, groupId: group.id }), 0);
  assert.equal((await db.groups.listSessions(account.id, group.id)).length, 0);
  await poll(gateway('90', '91', '92'));
  const pool = (db as unknown as { pool: Pool }).pool;
  await pool.query('UPDATE groups SET last_poll_at=1');
  await pool.query('UPDATE crawl_sessions SET last_poll_at=1');
  await poll(gateway());
  const sessions = await db.groups.listSessions(account.id, group.id);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionOldest, '90');
  assert.ok(Number(sessions[0].lastPollAt) > 1);
});

test('recall before original is durable, scoped and idempotent for scalar or array targets', async (t) => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  for (const id of [account.id, '1002']) {
    await db.accounts.upsertAccount({ accountId: id, ownerUserId: owner, profileDir: '/fixture/' + id });
    for (const gid of ['7', '8']) await db.groups.upsertGroup(id, gid, 'group');
  }
  const recall = (event: Record<string, unknown>) =>
    persistPublication(db, publisher, gateway(), group, fidQueue, event);
  await recall({ type: 'groupchat', info: { type: 331, gid: '7', ids: '20' } });
  await recall({ sub_type: 331, info: { gid: '7', ids: [20, 20] } });
  assert.equal(await db.messages.countMessages({ accountId: account.id, groupId: '7' }), 0);
  const url = (db as unknown as { pool: { options: { connectionString: string } } }).pool.options
    .connectionString;
  const resumed = new ChatDatabase(new Pool({ connectionString: url, max: 2 }));
  t.after(() => resumed.close());
  for (const [id, gid] of [
    [account.id, '7'],
    [account.id, '8'],
    ['1002', '7'],
  ]) {
    const g = { accountId: id, id: gid, name: 'g' };
    await pollLatest(resumed, gateway('20'), config, publisher, g, 'timer', fidQueue, log);
    const rows = await resumed.messages.listMessages({ accountId: id, groupId: gid, limit: 2 });
    assert.equal(Boolean(rows[0].isRecalled), id === account.id && gid === '7');
  }
  await recall({ sub_type: 331, info: { gid: '7', ids: 20 } });
  await recall({ sub_type: 321, info: info('20') });
  assert.equal((await db.alerts.claimPendingAlertEvents(20)).length, 3);
});

test('complete media needs no caption and inner REST notice and recall types survive push envelopes', () => {
  const media = { ...info('30'), media_type: 1, content: undefined, fids: ['404'] };
  const leave = { ...info('31'), type: 322, content: '成员退出了群聊', template: '成员退出了群聊' };
  const recall = { ...info('32'), type: 344, sub_type: 101, content: '某人撤回了一条消息' };
  for (const [outer, raw] of [
    [321, media],
    [323, leave],
    [331, recall],
  ] as const) {
    const m = pushMessage({ sub_type: outer, info: raw });
    assert.ok(m);
    assert.deepEqual(normalizeMessage(account.id, '7', m), normalizeMessage(account.id, '7', raw));
  }
  assert.equal(pushMessage({ sub_type: 321, info: { ...media, fids: [] } }), undefined);
});

test('a failed publication is retried while later events in the same packet still apply', async (t) => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  await db.accounts.upsertAccount({ accountId: account.id, ownerUserId: owner, profileDir: '/webim' });
  await db.groups.upsertGroup(account.id, '7', 'group');
  let stop = false,
    reads = 0;
  const calls: string[] = [];
  const session = {
    async next() {
      if (++reads === 1)
        return {
          events: [
            { sub_type: 321, info: info('20') },
            { sub_type: 331, info: { gid: '7', ids: [20] } },
          ],
        };
      while (!stop) await new Promise((r) => setTimeout(r, 10));
      return {};
    },
  };
  await consumePush(
    session as never,
    { has: () => true } as never,
    new AccountSessionGovernor({ mode: 'observe' }),
    async (_gid, event) => {
      calls.push(String(event.sub_type));
      if (calls.length === 1) throw new Error('temporary database failure');
      if (calls.length === 3) stop = true;
      return 'processed';
    },
    () => stop,
    () => {},
    log,
    db.webimInbox,
    account.id,
  );
  assert.deepEqual(calls, ['321', '331', '321']);
});

test('an online account lease blocks the historical probe before it can restore or rotate cookies', async (t) => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  await db.accounts.upsertAccount({
    accountId: account.id,
    configId: account.configId,
    ownerUserId: owner,
    profileDir: '/probe',
  });
  await db.accounts.acquireAccountLease(account.configId, 'online-worker', 120);
  let ran = false;
  await assert.rejects(
    withProbeSession(db, { accountId: account.id, configId: account.configId }, async () => {
      ran = true;
    }),
    /leased/,
  );
  assert.equal(ran, false);
  assert.equal((await db.accounts.getAccount(account.id))?.cookiesJson, null);
});

test('startup restrictions use bounded backoff', () => {
  for (const code of ['risk-control', 'rate-limit', 'permission'] as const) {
    const error = new WeiboApiError('restricted', code);
    assert.equal(workerRestartDelay(error, 0, 5000), 60000);
    assert.equal(workerRestartDelay(error, 1, 5000), 120000);
    assert.equal(workerRestartDelay(error, 8, 5000), 300000);
  }
});

test('--once reports every enabled account including pre-existing needs-login and exits nonzero', async (t) => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  const url = (db as unknown as { pool: { options: { connectionString: string } } }).pool.options
    .connectionString;
  const run = () =>
    spawnSync(process.execPath, ['--import', 'tsx', 'src/app/collector.ts', '--once'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        WEIBO_CHAT_DB_URL: url,
        WEIBO_CHAT_CONFIG: 'config.example.yaml',
        LOG_LEVEL: 'info',
      },
    });
  assert.equal(run().status, 2, 'no accounts means not executed');
  for (const id of ['2001', '2002'])
    await db.accounts.upsertAccount({ accountId: id, ownerUserId: owner, profileDir: '/once/' + id });
  await db.accounts.updateSessionStatus('2002', 'needs-login');
  for (let i = 0; i < 2; i++) {
    const result = run();
    assert.equal(result.status, i === 0 ? 1 : 2);
    const rows = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((r) => r.msg === 'one-shot account result');
    assert.deepEqual(
      rows.map((r) => [r.accountId, r.outcome]),
      [
        ['2001', i === 0 ? 'needs-login' : 'already-needs-login'],
        ['2002', 'already-needs-login'],
      ],
    );
  }
});

test('supervisor drains a worker before starting the newly verified QR generation', async () => {
  let generation = 0;
  const lifecycle: string[] = [];
  const supervisor = createAccountSupervisor({
    desired: async () => [{ ...account, sessionGeneration: generation }],
    globalShouldStop: () => false,
    log,
    runWorker: async (a, stop) => {
      lifecycle.push('started ' + a.sessionGeneration);
      while (!stop()) await new Promise((r) => setTimeout(r, 5));
      lifecycle.push('drained ' + a.sessionGeneration);
    },
  });
  await supervisor.reconcile();
  generation = 1;
  await supervisor.reconcile();
  await supervisor.stopAll();
  assert.deepEqual(lifecycle, ['started 0', 'drained 0', 'started 1', 'drained 1']);
});

test('sub_type 9999 attitudes do not trigger REST hint polling and disconnect freezes next reconnect boundary', async (t) => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  await db.accounts.upsertAccount({ accountId: account.id, ownerUserId: owner, profileDir: '/attitude' });
  await db.groups.upsertGroup(account.id, '7', 'group');

  const g = new ScriptedWeiboGateway([]);
  const res = await persistPublication(db, publisher, g, group, fidQueue, {
    sub_type: 9999,
    info: { id: '555', gid: '7', type: 9999 },
  });
  assert.equal(res, 'processed');
  assert.equal(g.requests.length, 0);

  let stop = false;
  let step = 0;
  const triggerCalls: Array<{ reason: string; capture?: boolean }> = [];
  const healthUpdates: boolean[] = [];
  await consumePush(
    {
      async next() {
        step++;
        if (step === 1) return { connected: true };
        if (step === 2) throw new Error('ws dropped');
        if (step === 3) return { connected: true };
        await new Promise((r) => setTimeout(r, 10));
        return {};
      },
    } as never,
    {
      has: () => true,
      async triggerAll(reason: string, opts?: { captureSession?: boolean }) {
        triggerCalls.push({ reason, capture: opts?.captureSession });
        if (triggerCalls.length === 2) stop = true;
      },
    } as never,
    new AccountSessionGovernor({ mode: 'observe' }),
    async () => 'processed',
    () => stop,
    () => {},
    log,
    db.webimInbox,
    account.id,
    {
      onRealtimeHealth: (healthy) => healthUpdates.push(healthy),
    },
  );

  assert.deepEqual(triggerCalls, [
    { reason: 'webim-connect', capture: undefined },
    { reason: 'webim-connect', capture: true },
  ]);
  assert.deepEqual(healthUpdates, [true, false, true, false]);
});
