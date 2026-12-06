import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, connect, type Socket } from 'node:net';
import { mediaFixture } from './retirement-media';
import { handback, record } from './retirement-fixture';
import { redisGate } from '../../pr3c/redis-gate';
import { until } from '../../pr2/support';

test(
  'real media admission on an in-flight reset and uncached video range',
  { timeout: 250000 },
  async (t) => {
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
        loc =
          '/api/ui/assets/proxy?' +
          new URLSearchParams({ accountId: '100', url: 'https://fixture.sinaimg.cn/review-range.mp4' });
      const range = async () => {
        const r = await fetch(base + loc, { headers: { ...f.h, range: 'bytes=1-3' } });
        const bytes = Buffer.from(await r.arrayBuffer());
        return {
          status: r.status,
          chunk: r.status === 206 ? bytes.toString('hex') : '',
          range: r.headers.get('content-range'),
          code: r.status >= 400 ? JSON.parse(bytes.toString()).code : '',
        };
      };
      const good = await range();
      assert.equal(good.status, 206);
      const rows = async () =>
        (await pg.query("select count(*)::int n from proxy_cache where cache_key like '%review-range.mp4'"))
          .rows[0].n;
      assert.equal(await rows(), 0);
      let hit = false;
      gate.dropReplyWhen((parts) => {
        if (hit || parts[0]?.toString().toUpperCase() !== 'GET' || parts[1]?.toString() !== f.master)
          return false;
        hit = true;
        return true;
      });
      const calls0 = f.calls();
      const x = await fetch(base + f.path('100', true), { headers: f.h });
      const firstError = x.status >= 400 ? (await x.json()).code : (await x.arrayBuffer(), '');
      assert.equal(hit, true);
      paused = true;
      for (const socket of sockets) socket.destroy();
      await until(
        async () => !(await raw.clientList()).some((c) => c.name === 'weibogroup-approved-media'),
        'business connection offline',
      );
      const offline = await range();
      const calls1 = f.calls();
      assert.deepEqual(offline, good);
      assert.equal(offline.chunk, '112233');
      assert.equal(offline.range, 'bytes 1-3/8');
      assert.equal(x.status, 503);
      assert.equal(calls1 - calls0, 1);
      assert.equal(await rows(), 0);
      assert.equal(await raw.exists('proxy_cache:100:https://fixture.sinaimg.cn/review-range.mp4'), 0);
      paused = false;
      gate.dropReplyWhen(() => false);
      await until(
        async () => {
          try {
            const r = await fetch(base + f.path('100'), { headers: f.h });
            await r.arrayBuffer();
            return r.status === 200;
          } catch {
            return false;
          }
        },
        'cache connection recovered',
        30000,
      );
      const recovered = await range();
      assert.equal(recovered.status, 206);
      // Lose the reply after a real image publication has executed. Preserve the
      // committed image and reconcile on the reconnected business client.
      let publicationLost = false;
      f.green();
      const beforeImage = f.calls();
      gate.dropReplyWhen((parts) => {
        if (
          publicationLost ||
          parts[0]?.toString().toUpperCase() !== 'EVAL' ||
          !parts.some((part) => part.includes(Buffer.from(f.colors[2]!.toString('base64'))))
        )
          return false;
        publicationLost = true;
        return true;
      });
      const image = await fetch(base + f.path('100', true), { headers: f.h });
      await image.arrayBuffer();
      assert.equal(image.status, 503);
      assert.equal(publicationLost, true);
      assert.equal(f.calls(), beforeImage + 1);
      gate.dropReplyWhen(() => false);
      assert.ok(
        (
          await pg.query('select data from proxy_cache where cache_key=$1', ['100:' + f.url])
        ).rows[0].data.equals(f.colors[2]),
      );
      assert.ok(
        Buffer.from(JSON.parse((await raw.get('proxy_cache:100:' + f.url))!).d, 'base64').equals(f.colors[2]),
      );
      await until(
        async () => {
          const r = await fetch(base + f.path('100'), { headers: f.h });
          const b = Buffer.from(await r.arrayBuffer());
          return r.status === 200 && b.equals(f.colors[2]);
        },
        'committed image remains coherent after publication reply loss',
        30000,
      );
      assert.equal(f.calls(), beforeImage + 1);
      t.diagnostic(
        'in-flight image publication reply lost: HTTP503, PG/L1 green, same-client recovery GET200 with no extra source call',
      );
      t.diagnostic(
        JSON.stringify({
          rangeBefore: good,
          rangeDuring: offline,
          rangeAfter: recovered,
          inflightResetHTTP: x.status,
          inflightCode: firstError,
          sourceCallsDuringOutage: calls1 - calls0,
          rangePGCacheRows: await rows(),
          otherApp: await raw.get('unrelated:business'),
        }),
      );
    } finally {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((r) => proxy.close(() => r()));
      await gate.close();
    }
  },
);
