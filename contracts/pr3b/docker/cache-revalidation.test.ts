import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, connect, type Socket } from 'node:net';
import { mediaFixture } from './retirement-media';
import { handback, record, https } from './retirement-fixture';
import { redisGate } from '../../pr3c/redis-gate';
import { until } from '../../pr2/support';

test('same business connection revalidates after a transient INFO error', { timeout: 250000 }, async (t) => {
  const f = await mediaFixture(t),
    { ctx, pg, raw } = f,
    gate = await redisGate(f.redisURL, f.bridge);
  const sockets = new Set<Socket>();
  let paused = false;
  const target = new URL(gate.url);
  const proxy = createServer((client) => {
    client.on('error', () => {});
    if (paused) {
      client.destroy();
      return;
    }
    const server = connect(Number(target.port), target.hostname);
    for (const sock of [client, server]) {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
    }
    server.on('error', () => client.destroy());
    server.on('close', () => client.destroy());
    client.on('close', () => server.destroy());
    server.pipe(client);
    client.pipe(server);
  }).listen(0, f.bridge);
  await once(proxy, 'listening');
  const addr = proxy.address();
  assert.ok(addr && typeof addr === 'object');
  try {
    const cfg = join(f.fixtures, 'ts-l1.json'),
      overlay = join(ctx.dir, 'ts-l1.yaml');
    writeFileSync(
      cfg,
      JSON.stringify({
        ...f.cfg,
        redisConnectTimeoutMs: 750,
        redisUrl: 'redis://' + f.bridge + ':' + addr.port,
      }),
    );
    writeFileSync(
      overlay,
      'services:\n  viewer-rollback:\n    environment:\n      WEIBO_CHAT_CONFIG: /fixture/ts-l1.json\n',
    );
    const ok = await handback(ctx, [f.transport, overlay]).done;
    assert.equal(ok.code, 0, ok.text);
    await f.relay.release();

    const base = 'http://' + ctx.run(f.guarded, 'port', 'viewer', '8787'),
      tls = 'https://' + ctx.run(f.guarded, 'port', 'nginx', '8443');
    const req = async (refresh = false) => {
      const r = await fetch(base + f.path('100', refresh), { headers: f.h });
      const v = Buffer.from(await r.arrayBuffer());
      return {
        status: r.status,
        code: r.status >= 400 ? JSON.parse(v.toString()).code : '',
        green: v.equals(f.colors[2]),
      };
    };
    f.green();
    assert.deepEqual(await req(true), { status: 200, code: '', green: true });
    const calls = f.calls(),
      key = '100:' + f.url;
    let hits = 0;
    gate.rejectWhen((parts) => {
      if (
        hits === 0 &&
        parts[0]?.toString().toUpperCase() === 'INFO' &&
        parts[1]?.toString().toLowerCase() === 'server'
      ) {
        hits++;
        gate.arm((next) => next[0]?.toString().toUpperCase() === 'INFO');
        return true;
      }
      return false;
    });
    for (const s of sockets) s.destroy();
    await until(() => hits === 1, 'single transient error while verifying reconnected cache', 30000);
    gate.rejectWhen(() => false);
    await until(() => gate.held, 'retry validation is pending', 7000);
    assert.equal((await req()).status, 503);
    assert.equal((await req(true)).status, 503);
    assert.equal(f.calls(), calls);
    const connectionBefore = (await raw.clientList()).find((c) => c.name === 'weibogroup-approved-media');
    assert.ok(connectionBefore);
    await gate.release();
    await until(
      async () => {
        const r = await req();
        return r.status === 200 && r.green;
      },
      'same connection revalidates without another disconnect',
      7000,
    );
    assert.deepEqual(await req(true), { status: 200, code: '', green: true });
    const connectionAfter = (await raw.clientList()).find((c) => c.name === 'weibogroup-approved-media');
    assert.equal(connectionAfter?.id, connectionBefore.id);
    assert.equal((await https(ctx.fixture, 'GET', tls + '/api/auth/me', f.h)).status, 200);
    assert.ok(
      (await pg.query('select data from proxy_cache where cache_key=$1', [key])).rows[0].data.equals(
        f.colors[2],
      ),
    );
    assert.ok(
      Buffer.from(JSON.parse((await raw.get('proxy_cache:' + key))!).d, 'base64').equals(f.colors[2]),
    );
    assert.equal(f.calls(), calls + 1);
    t.diagnostic(
      'one transient INFO error; same business connection automatically revalidated; read/refresh 200, PG/L1 green, one refresh source call',
    );
  } finally {
    for (const sock of sockets) sock.destroy();
    await new Promise<void>((r) => proxy.close(() => r()));
    await gate.close();
  }
});
