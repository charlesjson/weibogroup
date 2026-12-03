import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import { weiboFailureFixtures } from '../../testing/fake-weibo.js';
import { loadConfig } from '../../config.js';
import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import { createTestDatabase } from '../../db/testing.js';
import { createPublisherStub } from '../../testing/fake-weibo.js';
import { restoreAccount } from '../../weibo/go-session.js';
import { runAccountWorker } from './account-runtime.js';
import { runOnboardingLoop } from './onboarding.js';

async function until(check: () => Promise<boolean> | boolean, label: string, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail(label);
}

// Runs the production account scheduler, pipe protocol, HTTP client, cookie jar,
// WebIM state machine and PG transactions. Only the network peer is substituted.
test('QR to WebIM and paged recovery through the account worker', { timeout: 90000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weibo-api-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binary = join(root, 'collector-api-test');
  execFileSync('go', ['test', '-c', '-o', binary, './collectorapi']);
  const db = await createTestDatabase();
  t.after(() => db.close());
  const ownerUserId = BOOTSTRAP_OWNER_ID,
    uid = '70001',
    gid = '60001';
  const base = 9100000000000000000n;
  const mid = (i: number) => String(base + BigInt(i));
  const msg = (i: number) => ({
    gid,
    id: mid(i),
    time: 1700000000 + i,
    type: 321,
    content: 'fixture ' + i,
    media_type: i === 2 ? 1 : 0,
    ...(i === 2 ? { fids: ['4321'] } : {}),
    from_uid: '123',
    from_user: { id: 123, screen_name: 'Fixture' },
  });
  // Write bare JSON integers on the wire, beyond IEEE-754 precision.
  const wire = (value: unknown) => JSON.stringify(value).replace(/"(91\d{17})"/g, '$1');
  const qrid = randomUUID();
  const second = '70002',
    secondCredential = randomUUID();
  let credential = randomUUID(),
    checks = 0,
    latest = 2,
    expire = false,
    rotated = false,
    restRequests = 0,
    identityReads = 0,
    profileReads = 0;
  const reports = new Map<string, string>();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://fixture.invalid');
    const json = (body: unknown) => res.end(wire(body));
    switch (url.pathname) {
      case '/sso/v2/qrcode/image':
        return json({ retcode: 20000000, data: { qrid, image: '//v2.qr.weibo.cn/inf/gen' } });
      case '/inf/gen':
        return res.end(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      case '/sso/v2/qrcode/check':
        if (url.searchParams.get('qrid') !== qrid) return res.writeHead(400).end();
        return json(
          ++checks < 2
            ? { retcode: 50114002 }
            : { retcode: 20000000, data: { url: 'https://passport.weibo.com/confirmed' } },
        );
      case '/confirmed':
        res.setHeader('Set-Cookie', `fixture=${credential}; Secure; HttpOnly; Domain=.weibo.com; Path=/`);
        return res.writeHead(302, { Location: 'https://api.weibo.com/chat' }).end();
      case '/chat':
        return res.end();
    }
    if (
      req.headers.cookie === `fixture=${secondCredential}` &&
      url.pathname === '/webim/query_primary_info.json'
    )
      return json({ profile: { id: second } });
    if (url.pathname === '/webim/query_primary_info.json') identityReads++;
    if (expire) {
      res.statusCode = 403;
      return json(weiboFailureFixtures.authExpired);
    }
    if (req.headers.cookie !== `fixture=${credential}`) return res.writeHead(401).end();
    switch (url.pathname) {
      case '/webim/query_primary_info.json':
        return json({ profile: { id: uid, screen_name: 'Fixture' } });
      case '/webim/2/direct_messages/contacts.json':
        if (!rotated) {
          rotated = true;
          credential = randomUUID();
          res.setHeader(
            'Set-Cookie',
            `fixture=${credential}; Secure; HttpOnly; Domain=.weibo.com; Path=/; Max-Age=3600`,
          );
        }
        return json({ contacts: [{ user: { id: gid, type: 2, name: 'Fixture group' } }] });
      case '/webim/query_group.json':
        return json({
          group: {
            members: ['123'],
            member_infos: [{ uid: 123, screen_name: 'Fixture member' }],
            member_count: 1,
          },
        });
      case '/ajax/profile/info':
        profileReads++;
        return json({ ok: 1, data: { user: { id: 123, screen_name: 'Fixture member' } } });
      case '/ajax/profile/detail':
        return json({ ok: 1, data: { description: 'Fixture detail' } });
      case '/ajax/statuses/show':
        return res.writeHead(401).end();
      case '/2/mss/meta_query.json':
        await delay(250);
        return json({ filename: 'last-page.png' });
      case '/webim/groupchat/query_messages.json': {
        restRequests++;
        if (url.searchParams.get('id') !== gid) return res.writeHead(403).end();
        const bound = url.searchParams.get('max_mid')!;
        const n = bound === '0' ? latest : Number(BigInt(bound) - base - 1n);
        return json({ result: true, messages: [n - 1, n].filter((i) => i > 0).map(msg) });
      }
      case '/webim/report.json': {
        let body = '';
        for await (const chunk of req) body += chunk;
        const data = JSON.parse(new URLSearchParams(body).get('data')!);
        if (data.type === 1) reports.set(data.sid, 'init');
        else if (data.type === 3 && reports.has(data.sid)) reports.set(data.sid, data.client_id);
        else return res.writeHead(400).end();
        return json({ result: true });
      }
      default:
        return res.writeHead(404).end();
    }
  });
  const ws = new WebSocketServer({ server });
  let active: WebSocket | undefined,
    connections = 0,
    subscribed = 0;
  ws.on('connection', (socket, req) => {
    if (req.headers.cookie !== `fixture=${credential}`) {
      socket.close();
      return;
    }
    const client = randomUUID();
    connections++;
    socket.on('message', (buf) => {
      const [m] = JSON.parse(buf.toString());
      if (m.channel === '/meta/handshake')
        socket.send(wire([{ channel: m.channel, successful: true, clientId: client }]));
      if (m.channel === '/meta/subscribe') {
        const ok = m.subscription === '/im/' + uid && [...reports.values()].includes(client);
        socket.send(wire([{ channel: m.channel, subscription: m.subscription, successful: ok }]));
        if (ok) {
          active = socket;
          subscribed++;
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  t.after(() => {
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    server.closeAllConnections();
    server.close();
  });
  const original = [process.env.WEIBO_COLLECTOR_API, process.env.WEIBOGROUP_TEST_UPSTREAM];
  process.env.WEIBO_COLLECTOR_API = binary;
  process.env.WEIBOGROUP_TEST_UPSTREAM = '127.0.0.1:' + addr.port;
  t.after(() => {
    for (const [i, key] of ['WEIBO_COLLECTOR_API', 'WEIBOGROUP_TEST_UPSTREAM'].entries()) {
      if (original[i] === undefined) delete process.env[key];
      else process.env[key] = original[i];
    }
  });
  const config = {
    ...loadConfig('config.example.yaml'),
    profilesRootDir: root,
    historyScrollPages: 0,
    realtimeEnabled: true,
    queryCount: 2,
    pollIntervalMs: 60000,
    catchupIntervalMsRange: [0, 0] as [number, number],
  };
  const onboard = await db.onboarding.createSession({ ownerUserId, mode: 'qr' });
  let stopQr = false;
  const onboarding = runOnboardingLoop(
    db,
    config,
    () => {
      stopQr = true;
    },
    () => stopQr,
  );
  try {
    await until(
      async () => (await db.onboarding.getSession(onboard.id))?.status === 'awaiting_confirm',
      'phone confirmation',
    );
    await until(() => stopQr, 'confirmed');
  } finally {
    stopQr = true;
    await onboarding;
  }
  assert.equal((await db.onboarding.getSession(onboard.id))?.qrImage, undefined);
  // Historical browser snapshots may also carry unrelated or partitioned
  // cookies. Keep them for rollback without sending them to account requests.
  const oldCookies = JSON.parse(String((await db.accounts.getAccount(uid))!.cookiesJson));
  const retained = {
    name: 'partitioned',
    value: randomUUID(),
    domain: '.weibo.com',
    path: '/',
    partitionKey: 'https://other.invalid',
    secure: true,
  };
  await db.accounts.updateAccountCookies(uid, [...oldCookies, retained]);
  await db.groups.upsertGroup(uid, gid, 'Fixture group');
  const account = { id: uid, configId: uid, ownerUserId, label: uid, profileDir: root, enabled: true };
  const publisher = createPublisherStub();
  assert.equal(
    await runAccountWorker(db, config, publisher, account, () => false, { runOnce: true }),
    'collected',
  );
  const enriched = await db.messages.listMessages({ accountId: uid, groupId: gid, limit: 10 });
  assert.ok(
    enriched.some((m) => Array.isArray(m.assets) && m.assets.some((a) => a.title === 'last-page.png')),
    'one-shot drains the final page before closing the child',
  );
  let stopWorker = false;
  const worker = runAccountWorker(db, config, publisher, account, () => stopWorker);
  try {
    await until(() => subscribed === 1 && restRequests >= 2, 'WebIM subscription and initial reconciliation');
    const send = (socket: WebSocket, i: number, g = gid) =>
      socket.send(
        wire([
          { channel: '/im/' + uid, data: { type: 'groupchat', sub_type: 321, info: { ...msg(i), gid: g } } },
        ]),
      );
    send(active!, 4);
    send(active!, 3);
    send(active!, 4);
    send(active!, 10, '60002');
    await until(async () => (await db.messages.newestMessageId(uid, gid)) === mid(4), 'direct push insert');
    assert.equal((await db.groups.getState(uid, gid)).newestMid, mid(2));
    assert.equal(await db.messages.newestMessageId(uid, '60002'), undefined);
    latest = 9;
    active!.terminate();
    await until(() => connections >= 2 && subscribed >= 2, 'WebIM reconnect');
    await until(
      async () => (await db.messages.countMessages({ accountId: uid, groupId: gid })) === 9,
      'multi-page REST repair',
    );
    await until(async () => (await db.groups.findGaps(uid, gid)).length === 0, 'gap closure');
    const outbox = await db.alerts.claimPendingAlertEvents(50);
    assert.equal(outbox.length, 9);
    assert.equal(new Set(outbox.map((m) => m.messageId)).size, 9);
    assert.ok(rotated);
    const saved = JSON.parse(String((await db.accounts.getAccount(uid))!.cookiesJson)) as {
      name: string;
      partitionKey?: string;
    }[];
    assert.ok(saved.some((c) => c.name === retained.name && c.partitionKey === retained.partitionKey));
    const restart = await restoreAccount(db, uid, ownerUserId);
    const beforeVerify = identityReads;
    await assert.rejects(restart.session.get('https://weibo.com/ajax/statuses/show?id=xxx'), {
      code: 'permission',
    });
    assert.equal(restart.session.expired, false);
    await restart.session.verify();
    assert.ok(
      identityReads >= beforeVerify + 2,
      'refusal triggered a real primary-info probe and later verification still works',
    );
    await restart.session.close();
    await db.accounts.upsertAccount({
      accountId: second,
      uid: second,
      ownerUserId,
      profileDir: join(root, second),
    });
    await db.accounts.updateAccountCookies(
      second,
      JSON.parse(String((await db.accounts.getAccount(uid))!.cookiesJson)),
    );
    await assert.rejects(restoreAccount(db, second, ownerUserId), { code: 'auth' });
    await db.accounts.updateAccountCookies(second, [
      {
        name: 'fixture',
        value: secondCredential,
        domain: '.weibo.com',
        path: '/',
        secure: true,
        expires: -1,
      },
    ]);
    const other = await restoreAccount(db, second, ownerUserId);
    assert.equal(String(other.primary.profile?.id), second);
    await other.session.close();
    assert.equal(await db.messages.newestMessageId(second, gid), undefined);
    active!.send(
      wire([
        { channel: '/im/' + uid, data: { type: 'groupchat', sub_type: 331, info: { gid, ids: [mid(3)] } } },
      ]),
    );
    await until(() => publisher.groupUpdates.some((e) => e.source === 'realtime-recall'), 'recall event');
    await until(
      async () => profileReads > 0 && Boolean((await db.users.getUserProfile('123'))?.screenName),
      'real nonempty profile sync',
    );
    expire = true;
    active!.send(wire([{ channel: '/im/' + uid, data: { type: 'groupchat', info: { gid } } }]));
    await until(
      async () => (await db.accounts.getSessionStatus(uid)) === 'needs-login',
      'expired collection stopped',
    );
  } finally {
    stopWorker = true;
    await worker;
  }
  // The expired account must be recoverable from its own card with the same
  // UID, leaving its group and archived messages in place.
  expire = false;
  const rescan = await db.onboarding.createSession({ ownerUserId, targetAccountId: uid, mode: 'qr' });
  let stopRescan = false;
  const rescanLoop = runOnboardingLoop(
    db,
    config,
    () => {
      stopRescan = true;
    },
    () => stopRescan,
  );
  try {
    await until(() => stopRescan, 'confirmed targeted rescan');
  } finally {
    stopRescan = true;
    await rescanLoop;
  }
  assert.equal((await db.onboarding.getSession(rescan.id))?.status, 'success');
  assert.equal((await db.accounts.getAccount(uid))?.sessionGeneration, 1);
  assert.equal((await db.groups.trackedGroups(uid)).length, 1);
  assert.equal(await db.messages.countMessages({ accountId: uid, groupId: gid }), 9);
  const relogged = await restoreAccount(db, uid, ownerUserId);
  await relogged.session.close();
});
