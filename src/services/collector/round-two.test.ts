import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import Fastify from 'fastify';
import pino from 'pino';
import { ChatDatabase } from '../../db/index.js';
import { createTestDatabase, createTestDatabaseThrough } from '../../db/testing.js';
import { BOOTSTRAP_OWNER_ID as owner } from '../../db/ownership.js';
import { assertQueryMessagesResult, WeiboApiError } from '../../weibo/api.js';
import { restoreAccount } from '../../weibo/go-session.js';
import { createPublisherStub, ScriptedWeiboGateway, rawWeiboMessage } from '../../testing/fake-weibo.js';
import { registerAccountRoutes } from '../../viewer/routes/accounts.js';
import { registerOnboardingRoutes } from '../../viewer/routes/onboarding.js';
import type { ViewerContext } from '../../viewer/context.js';
import { consumePush, persistPublication, pushMessage } from './webim-stream.js';
import { pollLatest } from './messages.js';
import { initSessionAndQueueGapFills, runHistoryJobQuantum, shouldStopCatchupAt } from './history.js';
import { runAccountWorker } from './account-runtime.js';
import { AccountSessionGovernor } from './governor.js';
import { loadConfig } from '../../config.js';

const log = pino({ level: 'silent' }),
  publisher = createPublisherStub(),
  fidQueue = { enqueue() {}, async drain() {} };
const config = { ...loadConfig('config.example.yaml'), historyScrollPages: 0, queryCount: 3 };
const group = { accountId: 'alias', id: '7', name: 'fixture' };
const account = {
  id: 'alias',
  configId: 'alias',
  ownerUserId: owner,
  profileDir: '/alias',
  enabled: true,
  label: 'test',
};
const real = (id: string) => ({
  ...rawWeiboMessage(id, 1711111111),
  gid: '7',
  type: 321,
  media_type: 0,
  from_uid: '42',
  from_user: { id: '42', screen_name: 'Author' },
  content: 'original body',
});
const unused = {
  async queryMessages(): Promise<never> {
    throw new Error('unexpected REST repair');
  },
};
const poolOf = (db: ChatDatabase) =>
  (db as unknown as { pool: Pool & { options: { connectionString: string } } }).pool;
const query = (...ids: string[]) => new ScriptedWeiboGateway([{ messages: ids.map(real) }]);
async function setup(db: ChatDatabase, id = 'alias') {
  await db.accounts.upsertAccount({ ownerUserId: owner, accountId: id, profileDir: '/' + id });
  await db.groups.upsertGroup(id, '7', 'fixture');
}

test('same-MID recall preserves original author, timestamp and payload in both orders and both transports', async (t) => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  await setup(db);
  await setup(db, 'unrelated');
  let n = 0;
  for (const recallFirst of [true, false])
    for (const sub of [undefined, 101])
      for (const viaRest of [true, false])
        for (const recallRest of [true, false]) {
          const id = String(++n),
            original = { ...real(id), media_type: 1, fids: ['996'] };
          const notice = {
            id,
            gid: '7',
            time: 1711119999,
            type: 344,
            sub_type: sub,
            content: '某人撤回了一条消息',
            fids: ['notice-only'],
          };
          const saveOriginal = () =>
            viaRest
              ? pollLatest(
                  db,
                  new ScriptedWeiboGateway([{ messages: [original] }]),
                  config,
                  publisher,
                  group,
                  'timer',
                  fidQueue,
                  log,
                )
              : persistPublication(db, publisher, unused, group, fidQueue, { sub_type: 321, info: original });
          const saveRecall = () =>
            recallRest
              ? pollLatest(
                  db,
                  new ScriptedWeiboGateway([{ messages: [notice] }]),
                  config,
                  publisher,
                  group,
                  'timer',
                  fidQueue,
                  log,
                )
              : persistPublication(db, publisher, unused, group, fidQueue, { sub_type: 331, info: notice });
          if (recallFirst) {
            await saveRecall();
            await saveOriginal();
          } else {
            await saveOriginal();
            await saveRecall();
          }
          await saveOriginal();
          await saveRecall();
          const [row] = (
            await poolOf(db).query(
              'select sender_uid,sender_name,message_time,content,is_recalled,recall_placeholder,message_type,raw_json from messages where account_id=$1 and group_id=$2 and message_id=$3',
              [group.accountId, '7', id],
            )
          ).rows;
          assert.deepEqual(
            [
              row.sender_uid,
              row.sender_name,
              row.message_time,
              row.content,
              row.is_recalled,
              row.recall_placeholder,
              row.message_type,
              row.raw_json.content,
            ],
            ['42', 'Author', 1711111111, 'original body', 1, 0, 321, 'original body'],
          );
          const params = [group.accountId, '7', id];
          const assets = await poolOf(db).query(
            'select asset_type,asset_key from message_assets where (account_id,group_id,message_id)=($1,$2,$3)',
            params,
          );
          assert.deepEqual(assets.rows, [{ asset_type: 'fid', asset_key: '996' }]);
          const events = await poolOf(db).query(
            'select source,payload_json::jsonb as payload from alert_events where (account_id,group_id,message_id)=($1,$2,$3)',
            params,
          );
          assert.deepEqual(events.rows, [
            {
              source: viaRest ? 'latest-poll' : 'realtime',
              payload: {
                content: original.content,
                senderUid: '42',
                senderName: 'Author',
                messageTime: original.time,
                groupName: group.name,
              },
            },
          ]);
        }
  await pollLatest(
    db,
    query('1'),
    config,
    publisher,
    { ...group, accountId: 'unrelated' },
    'timer',
    fidQueue,
    log,
  );
  const outbox = await db.alerts.claimPendingAlertEvents(100);
  assert.equal(outbox.length, n + 1);
  const [other] = (await poolOf(db).query("select is_recalled from messages where account_id='unrelated'"))
    .rows;
  assert.equal(other.is_recalled, 0);
});

test('zero is a request sentinel and can never seal the 92-to-110 gap', async (t) => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  await setup(db);
  await initSessionAndQueueGapFills(db, query('90', '91', '92'), config, publisher, group, fidQueue, log);
  await initSessionAndQueueGapFills(db, query('110', '111', '112'), config, publisher, group, fidQueue, log);
  const [gap] = await db.groups.findGaps('alias', '7');
  assert.equal(gap.targetMid, '92');
  for (const id of [0, '0', '00', '', -1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => assertQueryMessagesResult('7', { messages: [{ id }] }), WeiboApiError);
    assert.equal(pushMessage({ sub_type: 321, info: { ...real('9'), id } }), undefined);
  }
  assert.equal(shouldStopCatchupAt('0', '92'), false);
  assert.doesNotThrow(() => assertQueryMessagesResult('7', { messages: [{ id: '9100000000000000001' }] }));
  await runHistoryJobQuantum({
    db,
    publisher,
    account,
    fidQueue,
    log,
    owner: 'worker',
    gateway: query('0', '108', '109'),
  });
  assert.deepEqual(await db.groups.findGaps('alias', '7'), [gap]);
  const state = await db.groups.getActiveCatchupJobForSession(gap.sessionId);
  assert.ok(state);
  assert.notEqual(state.completionReason, 'target-reached');
  assert.equal(await db.messages.countMessages({ accountId: 'alias', groupId: '7' }), 6);
});

test('attachment evidence shared with the normalizer gates direct publication', async (t) => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  await setup(db);
  const media = [
    {
      ...real('81'),
      content: undefined,
      media_type: 14,
      url_objects: [
        { object: { object_type: 'webpage', url: 'https://example.org/share', display_name: 'Share' } },
      ],
    },
    { ...real('82'), content: undefined, media_type: 4, voice: { fid: '4321' } },
    { ...real('83'), content: undefined, media_type: 1, fids: ['7654'] },
  ];
  for (const m of media) {
    assert.equal(
      await persistPublication(db, publisher, unused, group, fidQueue, { sub_type: 321, info: m }),
      'processed',
    );
    const rows = (
      await poolOf(db).query(
        'select asset_key from message_assets where account_id=$1 and group_id=$2 and message_id=$3',
        ['alias', '7', m.id],
      )
    ).rows;
    const key = m.id === '81' ? 'https://example.org/share' : m.id === '82' ? '4321' : '7654';
    assert.ok(rows.some((row) => row.asset_key === key));
  }
  const incomplete = { ...real('84'), media_type: 1, content: undefined, annotations: { unread_count: 4 } };
  const rest = new ScriptedWeiboGateway([{ messages: [{ ...real('84'), media_type: 1, fids: ['996'] }] }]);
  assert.equal(pushMessage({ sub_type: 321, info: incomplete }), undefined);
  await persistPublication(db, publisher, rest, group, fidQueue, { sub_type: 321, info: incomplete });
  assert.equal(rest.requests[0].maxMid, '85');
  assert.equal(
    (await poolOf(db).query("select asset_key from message_assets where message_id='84'")).rows[0]?.asset_key,
    '996',
  );
});

test('a full packet of persistent failures cannot block the next healthy group; restart resumes the deduplicated inbox', async (t) => {
  const db = await createTestDatabase({ poolMax: 3 });
  t.after(() => db.close());
  await setup(db);
  await db.groups.upsertGroup('alias', '8', 'healthy');
  const deadline = Date.now() + 20000;
  const backlog = Array.from({ length: 256 }, (_, i) => ({
    type: 'groupchat',
    sub_type: i === 0 ? 331 : 321,
    info: i === 0 ? { gid: '7', ids: ['42'] } : real(String(i + 1000)),
  }));
  let n = 0,
    attempts = 0,
    healthy = false;
  const wire = {
    next: async () => {
      if (n++ === 0) return { events: backlog };
      if (n === 2)
        return {
          events: [
            ...backlog.slice(0, 4),
            { type: 'groupchat', sub_type: 321, info: { ...real('999'), gid: '8' } },
          ],
        };
      while (!healthy && Date.now() < deadline) await delay(10);
      return {};
    },
  };
  const scheduler = { has: () => true, trigger: async () => {} } as never;
  await consumePush(
    wire as never,
    scheduler,
    new AccountSessionGovernor({ mode: 'enforce' }),
    async (gid, e) => {
      if (gid === '7') {
        attempts++;
        throw new WeiboApiError('persistent malformed event', 'malformed');
      }
      await persistPublication(db, publisher, unused, { ...group, id: gid }, fidQueue, e);
      healthy = true;
      return 'processed';
    },
    () => healthy || Date.now() >= deadline,
    () => {},
    log,
    db.webimInbox,
    'alias',
  );
  assert.ok(attempts <= 4, 'healthy group should get a turn after at most one in-flight failure');
  const total = await poolOf(db).query('select count(*)::int n from webim_inbox');
  assert.equal(total.rows[0].n, 256);
  // The final failed attempt holds the durable event without a hot retry.
  const held = (
    await poolOf(db).query('update webim_inbox set attempts=11 where payload like $1 returning id', [
      '%"sub_type":331%',
    ])
  ).rows[0];
  assert.equal(await db.webimInbox.defer(account.id, String(held.id), 11), true);
  await poolOf(db).query('update webim_inbox set next_at=0 where id=$1', [held.id]);
  assert.notEqual((await db.webimInbox.next(account.id))?.id, String(held.id));
  await poolOf(db).query('update webim_inbox set attempts=0 where account_id=$1 and id=$2', [
    account.id,
    held.id,
  ]);
  const reopened = new ChatDatabase(
    new Pool({ connectionString: poolOf(db).options.connectionString, max: 2 }),
  );
  t.after(() => reopened.close());
  // Fast-forward the durable backoff to exercise restart without sleeping.
  await poolOf(db).query('update webim_inbox set next_at=0');
  let recovered = 0;
  await consumePush(
    {
      next: async () => {
        while (recovered < 256 && Date.now() < deadline) await delay(10);
        return {};
      },
    } as never,
    scheduler,
    new AccountSessionGovernor({ mode: 'enforce' }),
    async (gid, e) => {
      await persistPublication(reopened, publisher, unused, { ...group, id: gid }, fidQueue, e);
      recovered++;
      return 'processed';
    },
    () => recovered === 256 || Date.now() >= deadline,
    () => {},
    log,
    reopened.webimInbox,
    'alias',
  );
  await persistPublication(reopened, publisher, unused, group, fidQueue, { sub_type: 321, info: real('42') });
  assert.equal(
    (await poolOf(db).query("select is_recalled from messages where message_id='42'")).rows[0].is_recalled,
    1,
  );
  assert.equal((await poolOf(db).query('select count(*)::int n from webim_inbox')).rows[0].n, 0);
  assert.equal(await db.messages.countMessages({ accountId: 'alias', groupId: '8' }), 1);
});

test(
  '0082 alias and empty poll survive upgrade, conflicting creates, rescan and truthful CLI completion',
  { timeout: 60000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'collector-0082-'));
    t.after(() => rmSync(dir, { force: true, recursive: true }));
    const old = await createTestDatabaseThrough(82);
    t.after(() => old.close());
    const seed = poolOf(old);
    const uid = '91001',
      freshCredential = randomUUID();
    let credential = randomUUID();
    const cookies = (value: string) => [
      { name: 'fixture', value, domain: '.weibo.com', path: '/', expires: -1, secure: true },
    ];
    await seed.query(
      "insert into accounts(account_id,uid,owner_user_id,label,profile_dir,cookies_json,enabled,updated_at) values('alias',$1,$2,'original',$3,$4,1,1)",
      [uid, owner, join(dir, 'alias'), JSON.stringify(cookies(credential))],
    );
    await seed.query(
      "insert into groups(account_id,group_id,name,tracked,updated_at) values('alias','7','group',1,1)",
    );
    await seed.query(
      "insert into crawl_sessions(account_id,group_id,session_newest,session_oldest,created_at,updated_at) values('alias','7','0','0',1,1)",
    );
    await seed.query(
      "insert into history_jobs(account_id,group_id,job_kind,target_mid,cursor_mid,created_at,updated_at) values('alias','7','catchup','0','90',1,1)",
    );
    const db = await ChatDatabase.open(seed.options.connectionString);
    t.after(() => db.close());
    await db.auth.register({ username: 'first-fixture', passwordHash: 'test', registrationEnabled: true });
    const other = await db.auth.register({
      username: 'second-fixture',
      passwordHash: 'test',
      registrationEnabled: true,
    });
    const root = join(dir, 'profiles');
    mkdirSync(root);
    const app = Fastify();
    t.after(() => app.close());
    app.addHook('onRequest', async (request) => {
      request.principal = {
        userId: request.headers['x-other'] ? other.id : owner,
        role: 'user',
        username: 'fixture',
        credential: 'session',
      };
    });
    const context = { db, config: { ...config, profilesRootDir: root } } as ViewerContext;
    registerAccountRoutes(app, context);
    registerOnboardingRoutes(app, context);
    const manual = (id: string, foreign = false) =>
      app.inject({
        method: 'POST',
        url: '/api/admin/accounts',
        headers: foreign ? { 'x-other': '1' } : {},
        payload: { accountId: id, profileDir: join(root, id), label: 'manual' },
      });
    for (const foreign of [false, true]) assert.equal((await manual(uid, foreign)).statusCode, 409);
    assert.equal((await db.accounts.accountForVerifiedUid(uid))?.accountId, 'alias');
    async function awaiting(targetAccountId?: string, foreign = false) {
      const ret = await app.inject({
        method: 'POST',
        url: '/api/admin/onboarding',
        headers: foreign ? { 'x-other': '1' } : {},
        payload: { mode: 'qr', targetAccountId },
      });
      assert.equal(ret.statusCode, 200);
      const id = Number(ret.json().session.id);
      await db.onboarding.update(id, {
        status: 'awaiting_confirm',
        qrExpiresAt: (await db.groups.currentEpoch()) + 60,
      });
      return id;
    }
    const add = await awaiting();
    await assert.rejects(
      db.onboarding.completeQr(
        add,
        { accountId: uid, uid, ownerUserId: owner, profileDir: join(root, 'bad') },
        cookies(freshCredential),
      ),
      /USE_RESCAN/,
    );
    const different = '91002',
      racing = await awaiting(undefined, true);
    const [created, qr] = await Promise.all([
      manual(different),
      db.onboarding
        .completeQr(
          racing,
          { accountId: different, uid: different, ownerUserId: other.id, profileDir: join(root, 'qr') },
          cookies(freshCredential),
        )
        .catch(() => false),
    ]);
    assert.equal(Number(created.statusCode === 200) + Number(qr), 1);
    assert.equal(
      (await seed.query('select count(*)::int n from accounts where account_id=$1 or uid=$1', [different]))
        .rows[0].n,
      1,
    );
    // The account PK alone cannot serialize a writer of an alias with a
    // simultaneous manual claim of that alias's numeric UID.
    const [aliasWon, manualClaim] = await Promise.all([
      db.accounts.insertNewAccount({
        ownerUserId: other.id,
        accountId: 'racing-alias',
        uid: '91003',
        profileDir: join(root, 'racing-alias'),
        enabled: false,
      }),
      manual('91003'),
    ]);
    assert.equal(Number(aliasWon) + Number(manualClaim.statusCode === 200), 1);
    assert.equal(
      (await db.accounts.accountForVerifiedUid('91003'))?.accountId,
      aliasWon ? 'racing-alias' : '91003',
    );
    if (!aliasWon) await db.accounts.updateAccount('91003', { enabled: false });
    const binary = join(dir, 'api.test');
    execFileSync('go', ['test', '-c', '-o', binary, './collectorapi']);
    let identityHTML = '',
      identityStatus = 200,
      latest = 92;
    const cursors: string[] = [];
    const server = createServer((req, res) => {
      if (req.headers.cookie !== 'fixture=' + credential) return res.writeHead(401).end();
      const url = new URL(req.url!, 'http://fixture.invalid');
      if (url.pathname.endsWith('query_primary_info.json')) {
        if (identityHTML)
          return res.writeHead(identityStatus, { 'Content-Type': 'text/html' }).end(identityHTML);
        return res.end(JSON.stringify({ profile: { id: uid, screen_name: 'fixture' } }));
      }
      if (url.pathname.endsWith('contacts.json'))
        return res.end(JSON.stringify({ contacts: [{ user: { id: '7', type: 2, name: 'group' } }] }));
      if (url.pathname.endsWith('query_messages.json')) {
        const cursor = url.searchParams.get('max_mid')!;
        cursors.push(cursor);
        const ids =
          cursor === '0' ? [latest - 2, latest - 1, latest] : cursor === '110' ? [107, 108, 109] : [];
        return res.end(JSON.stringify({ result: true, messages: ids.map((n) => real(String(n))) }));
      }
      return res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const env = { WEIBO_COLLECTOR_API: binary, WEIBOGROUP_TEST_UPSTREAM: '127.0.0.1:' + addr.port };
    const originalEnv = { ...process.env };
    Object.assign(process.env, env);
    t.after(() => {
      for (const k of Object.keys(env)) {
        if (originalEnv[k] === undefined) delete process.env[k];
        else process.env[k] = originalEnv[k];
      }
    });
    const recovered = await restoreAccount(db, 'alias', owner);
    assert.equal(recovered.primary.profile?.id, uid);
    await recovered.session.close();
    const rescan = await awaiting('alias');
    assert.equal(
      await db.onboarding.completeQr(
        rescan,
        { accountId: uid, uid, ownerUserId: owner, profileDir: join(root, 'unused') },
        cookies(freshCredential),
      ),
      true,
    );
    credential = freshCredential;
    const refreshed = await restoreAccount(db, 'alias', owner);
    assert.equal(refreshed.primary.profile?.id, uid);
    await refreshed.session.close();
    const scoped = {
      ...process.env,
      WEIBO_CHAT_DB_URL: seed.options.connectionString,
      WEIBO_CHAT_CONFIG: 'config.example.yaml',
      LOG_LEVEL: 'silent',
      LOG_DIR: dir,
    };
    // Run the real collector entry point on the upgraded 0082 snapshot.
    await db.accounts.updateAccount(different, { enabled: false });
    await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/app/collector.ts', '--once'], {
      env: scoped,
    });
    assert.deepEqual(await db.groups.findGaps('alias', '7'), []);
    assert.equal(
      (
        await seed.query(
          "select count(*)::int n from history_jobs where job_kind='catchup' and status in ('queued','running','paused','canceling')",
        )
      ).rows[0].n,
      0,
    );
    assert.equal(await db.groups.historyCursor('alias', '7'), '90');
    latest = 112;
    await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/app/collector.ts', '--once'], {
      env: scoped,
    });
    assert.equal((await db.groups.findGaps('alias', '7')).length, 1);
    cursors.length = 0;
    const cli = await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', 'src/tools/history-crawl.ts', '--account', 'alias', '--group', '7'],
      { env: scoped },
    ).then(
      () => ({ code: 0, stdout: '' }),
      (e: { code: number; stdout: string }) => e,
    );
    assert.equal(cli.code, 3);
    assert.match(cli.stdout, /"outcome":"incomplete-gaps","openGaps":1/);
    assert.doesNotMatch(cli.stdout, /fully crawled/);
    assert.deepEqual(cursors, ['90', '90']);
    // Explicit login HTML on 200 and 403 both require an actual new login.
    const current = { ...account, sessionGeneration: 1 };
    identityHTML = '<html><title>登录 - 微博</title><body>请先登录</body></html>';
    for (const status of [200, 403]) {
      await db.accounts.updateSessionStatus('alias', 'active');
      identityStatus = status;
      assert.equal(
        await runAccountWorker(db, config, publisher, current, () => false, { runOnce: true }),
        'needs-login',
      );
      assert.equal(await db.accounts.getSessionStatus('alias'), 'needs-login');
    }
    for (const [status, body, code] of [
      [200, '<html>temporary splash</html>', 'malformed'],
      [200, '<html>请完成安全验证</html>', 'risk-control'],
      [502, '<html>login required</html>', 'http'],
    ] as const) {
      await db.accounts.updateSessionStatus('alias', 'active');
      identityStatus = status;
      identityHTML = body;
      await assert.rejects(
        runAccountWorker(db, config, publisher, current, () => false, { runOnce: true }),
        { code },
      );
      assert.equal(await db.accounts.getSessionStatus('alias'), 'degraded');
    }
  },
);
