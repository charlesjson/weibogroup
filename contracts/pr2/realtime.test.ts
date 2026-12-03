import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, connect, type Socket } from 'node:net';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createClient } from 'redis';
import { WebSocket } from 'ws';
import { ChatDatabase } from '../../src/db';
import { loadConfig } from '../../src/config';
import { createEventPublisher, createEventSubscriber } from '../../src/event-bus';
import { generateSessionToken, hashSessionToken } from '../../src/auth/session';
import { binary, child, config, database, sandbox, success, until, type Child } from './support';

const frames = [
  {
    type: 'group-updated',
    accountId: 'alias',
    groupId: '7',
    newestMessageId: '9007199254740993',
    lastMessageTime: 1700000000,
    source: 'poll',
  },
  {
    type: 'history-job-updated',
    accountId: 'alias',
    groupId: '7',
    id: 71,
    status: 'running',
    savedCount: 0,
    fetchedCount: 1,
    exhausted: false,
    cursorMid: '9007199254740992',
    error: '',
  },
  { type: 'account-status', accountId: 'alias', online: false, sessionStatus: 'needs-login' },
] as const;
function collect(p: Child) {
  return p
    .stdout()
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line));
}
function managed(t: TestContext, p: Child) {
  t.after(async () => {
    p.proc.kill('SIGKILL');
    await p.done;
  });
  return p;
}
async function stop(p: Child) {
  p.proc.kill('SIGTERM');
  await success(p);
}
function redisURL() {
  const u = process.env.WEIBO_CHAT_TEST_REDIS_URL;
  assert.ok(u, 'Set a dedicated Redis test URL');
  return u;
}
async function relay(t: TestContext, url: string) {
  const upstream = new URL(url);
  const sockets = new Set<Socket>();
  let online = true;
  const server = createServer((front) => {
    if (!online) {
      front.destroy();
      return;
    }
    const back = connect(Number(upstream.port || 6379), upstream.hostname);
    for (const s of [front, back]) {
      sockets.add(s);
      s.on('error', () => {});
      s.once('close', () => {
        sockets.delete(s);
        front.destroy();
        back.destroy();
      });
    }
    front.pipe(back).pipe(front);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  t.after(() => {
    for (const s of sockets) s.destroy();
    return new Promise<void>((ok) => server.close(() => ok()));
  });
  const downstream = new URL(url);
  downstream.hostname = '127.0.0.1';
  downstream.port = String(addr.port);
  return {
    url: downstream.toString(),
    setOnline(value: boolean) {
      online = value;
      if (!value) for (const s of sockets) s.destroy();
    },
  };
}

test(
  'cross-language pub/sub preserves shape, order and explicit zero values on both channels',
  { timeout: 60000 },
  async (t) => {
    const dir = sandbox(t, 'pr2-events-'),
      peer = binary(dir, 'peer', './contracts/support/archive-peer');
    for (const channel of [undefined, 'archive:contract']) {
      const path = config(dir, 'postgres://unused/test', { redisUrl: redisURL(), redisChannel: channel });
      const env = { WEIBO_CHAT_CONFIG: path };
      const cfg = loadConfig(path),
        received: unknown[] = [];
      const tsSub = await createEventSubscriber(cfg, (e) => received.push(e));
      const tsPub = await createEventPublisher(cfg);
      assert.equal(tsSub.available, true);
      const goSub = managed(t, child(peer, ['subscribe'], dir, env));
      try {
        await until(() => collect(goSub)[0] === 'subscribed', 'Go subscription acknowledgement');
        await tsPub.publishGroupUpdated(frames[0]);
        await tsPub.publishHistoryJobUpdated(frames[1]);
        await tsPub.publishAccountStatus(frames[2]);
        await until(() => collect(goSub).length >= 4, 'TS to Go');
        assert.deepEqual(collect(goSub).slice(1), frames);
        const goPub = child(peer, ['publish'], dir, env);
        goPub.proc.stdin.end(frames.map((f) => JSON.stringify(f)).join('\n') + '\n');
        await success(goPub);
        await until(() => received.length >= 6 && collect(goSub).length >= 7, 'Go to TS');
        assert.deepEqual(received, [...frames, ...frames]);
        assert.deepEqual(collect(goSub).slice(1), received);
        const raw = createClient({ url: redisURL() });
        await raw.connect();
        try {
          const name = channel ?? 'weibogroup:group-updates';
          for (const wrong of [
            { ...frames[0], newestMessageId: 12 },
            { ...frames[1], id: '71' },
            { ...frames[2], online: 1 },
          ])
            await raw.publish(name, JSON.stringify(wrong));
          await raw.publish(name, JSON.stringify(frames[2]));
          await until(() => collect(goSub).length >= 8, 'valid marker after invalid wire events');
          assert.deepEqual(collect(goSub).slice(7), [frames[2]]);
        } finally {
          await raw.quit();
        }
        const invalid = child(peer, ['publish'], dir, env);
        invalid.proc.stdin.end(JSON.stringify({ ...frames[0], newestMessageId: 123 }) + '\n');
        assert.notEqual((await invalid.done).code, 0);
      } finally {
        await stop(goSub);
        await Promise.all([tsPub.close(), tsSub.close()]);
      }
    }
  },
);

test(
  'real viewer and Go observer reconcile PG through a Redis outage, reconnect and consume repeated hints',
  { timeout: 90000 },
  async (t) => {
    const dir = sandbox(t, 'pr2-handoff-'),
      peer = binary(dir, 'peer', './contracts/support/archive-peer'),
      target = await database(t);
    const pipe = await relay(t, redisURL());
    const channel = 'archive:handoff:' + target.name;
    const inspector = createClient({ url: redisURL() });
    await inspector.connect();
    t.after(() => inspector.quit().then(() => {}));
    const portProbe = createServer().listen(0, '127.0.0.1');
    await once(portProbe, 'listening');
    const addr = portProbe.address();
    assert.ok(addr && typeof addr === 'object');
    const port = addr.port;
    await new Promise<void>((ok) => portProbe.close(() => ok()));
    const path = config(dir, target.url, {
      webPort: port,
      redisUrl: pipe.url,
      redisChannel: channel,
      redisConnectTimeoutMs: 500,
    });
    const env = { WEIBO_CHAT_CONFIG: path };
    symlinkSync(resolve('drizzle-pg'), join(dir, 'drizzle-pg'));
    symlinkSync(resolve('public'), join(dir, 'public'));
    mkdirSync(join(dir, 'src/weibo'), { recursive: true });
    symlinkSync(resolve('src/weibo/certs'), join(dir, 'src/weibo/certs'));
    const db = await ChatDatabase.open(target.url);
    try {
      const owner = await db.auth.register({
        username: 'owner',
        passwordHash: 'unused',
        registrationEnabled: true,
      });
      await db.accounts.upsertAccount({
        accountId: 'alias',
        ownerUserId: owner.id,
        uid: '91001',
        profileDir: '/fixture',
      });
      await db.groups.upsertGroup('alias', '7', 'Archive');
      const token = generateSessionToken(),
        cookie = 'wg_session=' + token;
      await db.auth.createSession({
        userId: owner.id,
        tokenHash: hashSessionToken(token),
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      });
      const a = '9007199254740992',
        b = '9007199254740993',
        c = '9007199254740994',
        d = '9007199254740995';
      const insert = async (mid: string) =>
        db.messages.upsertMessage({
          accountId: 'alias',
          groupId: '7',
          messageId: mid,
          messageTime: 1700000000,
          content: 'fixture',
          rawJson: {},
        });
      await insert(a);
      const viewer = managed(
        t,
        child(
          process.execPath,
          ['--require', resolve('contracts/support/loopback-listen.cjs'), resolve('dist/app/viewer.js')],
          dir,
          { ...env, LOG_LEVEL: 'info' },
        ),
      );
      await until(() => viewer.stdout().includes('viewer listening'), 'TS viewer startup');
      const base = 'http://127.0.0.1:' + port;
      const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws?live=1&accountId=alias&groupId=7', {
        headers: { cookie, origin: base },
      });
      const updates: any[] = [];
      ws.on('message', (buf) => updates.push(JSON.parse(buf.toString())));
      t.after(() => ws.terminate());
      await until(() => updates[0]?.type === 'ready', 'browser subscription');
      const watch = managed(t, child(peer, ['watch'], dir, env));
      const state = (mid: string, n: number) => [true, n, mid, 1700000000, 0];
      await until(() => collect(watch).length > 0, 'initial PG checkpoint');
      assert.deepEqual(collect(watch), [state(a, 1)]);
      const subscribers = async () => Number((await inspector.pubSubNumSub(channel))[channel]);
      await until(async () => (await subscribers()) === 2, 'both Redis subscriptions');
      pipe.setOnline(false);
      await until(async () => (await subscribers()) === 0, 'disconnected Redis clients');
      const publish = async (mid: string, n = 1) => {
        const p = child(peer, ['publish'], dir, env);
        const value = JSON.stringify({ ...frames[0], newestMessageId: mid, source: 'go-handoff' });
        p.proc.stdin.end(Array(n).fill(value).join('\n') + '\n');
        return p.done;
      };
      await insert(b);
      const pendingJob = await db.groups.enqueueInitialBackfillJob('alias', '7', {
        requestCount: 20,
        requestedPages: 3,
      });
      assert.notEqual((await publish(b)).code, 0, 'isolated publisher must fail during outage');
      await until(() => collect(watch).length === 2, 'Go PG catch-up');
      assert.deepEqual(collect(watch)[1], state(b, 2));
      await until(
        () =>
          updates.some(
            (e) => e.source === 'db-poll' && e.window?.messages.some((m: any) => m.messageId === b),
          ),
        'actual viewer PG catch-up',
        22000,
      );
      await until(
        () =>
          updates.some(
            (e) => e.type === 'history-job-updated' && e.id === pendingJob.id && e.status === 'queued',
          ),
        'PG recovery of history job while Redis is down',
        15000,
      );
      pipe.setOnline(true);
      await until(async () => (await subscribers()) === 2, 'Redis re-subscription', 15000);
      const commit = async (mid: string) => success(child(peer, ['commit', mid], dir, env));
      await commit(c);
      assert.equal((await publish(c, 2)).code, 0);
      await until(
        () =>
          updates.some((e) => e.source === 'go-handoff' && e.newestMessageId === c) &&
          collect(watch).length >= 3,
        'recovered Go-to-viewer hint',
      );
      await commit(d);
      assert.equal((await publish(d)).code, 0);
      await until(
        () =>
          updates.some((e) => e.source === 'go-handoff' && e.newestMessageId === d) &&
          collect(watch).length >= 4,
        'ordered tail',
      );
      assert.deepEqual(collect(watch), [state(a, 1), state(b, 2), state(c, 3), state(d, 4)]);
      const page = await fetch(
        base + '/api/ui/messages/window?accountId=alias&groupId=7&afterMessageId=' + a,
        { headers: { cookie } },
      );
      assert.equal(page.status, 200);
      assert.deepEqual(
        (await page.json()).messages.map((m: any) => m.messageId),
        [b, c, d],
      );
      await stop(watch);
      await until(async () => (await subscribers()) === 1, 'Go subscriber released');
      pipe.setOnline(false);
      const restarted = managed(t, child(peer, ['watch'], dir, env));
      await until(() => collect(restarted).length > 0, 'offline Go restart');
      assert.deepEqual(collect(restarted), [state(d, 4)]);
      pipe.setOnline(true);
      await until(async () => (await subscribers()) === 2, 'initially-offline observer recovers', 15000);
      await stop(restarted);
      // A one-hour poll cannot explain two successive prompt checkpoints.
      const hints = managed(t, child(peer, ['watch', '1h'], dir, env));
      await until(() => collect(hints).length === 1, 'initial long-poll state');
      await until(async () => (await subscribers()) === 2, 'long-poll watcher subscription');
      const expected = [state(d, 4)];
      for (const [mid, count] of [
        ['9007199254740996', 5],
        ['9007199254740997', 6],
      ] as const) {
        await commit(mid);
        assert.equal((await publish(mid)).code, 0);
        expected.push(state(mid, count));
        await until(
          () => collect(hints).length >= expected.length,
          'Redis wakes Go reader before its next PG poll',
          3000,
        );
      }
      assert.deepEqual(collect(hints), expected);
      await stop(hints);
      pipe.setOnline(false);
      await until(async () => (await subscribers()) === 0, 'final outage before TS shutdown');
      ws.close();
      await once(ws, 'close');
      await stop(viewer);
      await until(async () => (await subscribers()) === 0, 'all subscriptions released');
    } finally {
      await db.close();
    }
  },
);
