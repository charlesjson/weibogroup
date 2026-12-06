import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, connect, type Socket } from 'node:net';
import { once } from 'node:events';
import { until } from '../../pr2/support';
import { mediaFixture } from './retirement-media';
import { handback, inspect, https, record } from './retirement-fixture';
async function docker(args: string[]) {
  const p = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (c) => (out += c));
  p.stderr.on('data', (c) => (out += c));
  const [code] = await once(p, 'close');
  assert.equal(code, 0, out);
  return out;
}

for (const phase of ['admission', 'restart', 'live'] as const)
  test('approved business media Redis ' + phase + ' failure and recovery', { timeout: 300000 }, async (t) => {
    const f = await mediaFixture(t),
      { ctx, raw, pg } = f,
      target = new URL(f.redisURL),
      sockets = new Set<Socket>();
    let armed = false,
      blockedUntil = 0,
      triggered = false,
      losses = 0,
      blockAll = false;
    const marker = join(ctx.dir, 'start-marker');
    const proxy = createServer((client) => {
      sockets.add(client);
      client.on('error', () => {});
      client.on('close', () => sockets.delete(client));
      if (blockAll || Date.now() < blockedUntil) {
        losses++;
        const timeout = setTimeout(() => client.destroy(), 5000);
        client.on('close', () => clearTimeout(timeout));
        return;
      }
      const remote = connect(Number(target.port), target.hostname);
      sockets.add(remote);
      remote.on('error', () => client.destroy());
      remote.on('close', () => {
        sockets.delete(remote);
        client.destroy();
      });
      let inspected = false;
      client.on('data', (b) => {
        if (b.toString().toLowerCase().includes('$6\r\nclient\r\n$4\r\ninfo\r\n')) inspected = true;
      });
      client.on('close', () => {
        remote.destroy();
        if (armed && inspected && (phase !== 'admission' || existsSync(marker))) {
          armed = false;
          triggered = true;
          blockedUntil = Date.now() + 4500;
        }
      });
      client.pipe(remote);
      remote.pipe(client);
    }).listen(0, f.bridge);
    await once(proxy, 'listening');
    const address = proxy.address();
    assert.ok(address && typeof address === 'object');
    try {
      const file = join(f.fixtures, 'business-cache.json'),
        overlay = join(ctx.dir, 'cache.yaml');
      writeFileSync(
        file,
        JSON.stringify({
          ...f.cfg,
          redisUrl: 'redis://' + f.bridge + ':' + address.port,
          redisConnectTimeoutMs: 300,
        }),
      );
      writeFileSync(
        overlay,
        'services:\n  viewer-rollback:\n    environment:\n      WEIBO_CHAT_CONFIG: /fixture/business-cache.json\n',
      );
      if (phase === 'admission') {
        const bin = join(ctx.dir, 'start-wrapper');
        mkdirSync(bin);
        const real = execFileSync('which', ['docker'], { encoding: 'utf8' }).trim();
        writeFileSync(
          join(bin, 'docker'),
          '#!' +
            process.execPath +
            '\n' +
            `const fs=require('fs'),cp=require('child_process'),args=process.argv.slice(2);if(args.includes('up')&&args.includes('viewer-rollback'))fs.writeFileSync(${JSON.stringify(marker)},'start');const r=cp.spawnSync(${JSON.stringify(real)},args,{stdio:'inherit'});process.exit(r.status??1)`,
        );
        chmodSync(join(bin, 'docker'), 0o755);
        ctx.fixture.env.PATH = bin + ':' + process.env.PATH;
        armed = true;
      }
      const job = handback(ctx, [f.transport, overlay]);
      if (phase === 'admission') {
        await until(() => triggered, 'approval connection ended', 90000);
        const journal = JSON.parse(
          readFileSync(join(ctx.fixture.env.WG_HANDBACK_STATE_DIR!, 'journal.json'), 'utf8'),
        );
        assert.equal(journal.accepted, false);
      }
      const result = await job.done;
      record(t, 'business cache ' + phase, result);
      if (result.code !== 0) {
        assert.equal(phase, 'admission');
        await until(() => Date.now() > blockedUntil, 'outage ended');
        await f.arun(
          [...f.native, f.transport],
          'up',
          '-d',
          '--pull',
          'never',
          '--no-build',
          '--force-recreate',
          '--wait',
          '--remove-orphans',
          'viewer',
          'nginx',
        );
        const retry = await handback(ctx, [f.transport, overlay]).done;
        assert.equal(retry.code, 0, retry.text);
      }
      const id = ctx.run(f.guarded, 'ps', '-q', 'viewer-rollback'),
        base = 'http://' + ctx.run(f.guarded, 'port', 'viewer', '8787'),
        tls = 'https://' + ctx.run(f.guarded, 'port', 'nginx', '8443'),
        key = 'proxy_cache:100:' + f.url;
      const l1 = async () => {
        const v = await raw.get(key);
        return v ? Buffer.from(JSON.parse(v).d, 'base64') : Buffer.alloc(0);
      };
      await until(
        async () =>
          (await raw.clientList()).some((c) => c.name === 'weibogroup-approved-media' && c.db === 0),
        'actual business client connected',
        45000,
      );
      assert.ok((await f.bytes(base, '100', true)).equals(f.colors[1]));
      assert.ok((await l1()).equals(f.colors[1]));
      await f.relay.release();
      if (phase === 'restart') {
        await docker(['stop', '--timeout', '-1', id]);
        armed = true;
        await docker(['start', id]);
        await until(() => triggered, 'restart transient outage', 30000);
        await until(() => Date.now() > blockedUntil, 'same Redis recovered');
        await until(
          () => inspect(id).State.Health?.Status === 'healthy',
          'TS restarts only with verified cache',
          60000,
        );
      }
      if (phase === 'live') {
        blockAll = true;
        for (const s of sockets) s.destroy();
        const before = f.calls(),
          oldPG = (await pg.query('select data from proxy_cache where cache_key=$1', ['100:' + f.url]))
            .rows[0].data;
        await until(async () => {
          const r = await fetch(base + f.path('100', true), { headers: f.h });
          await r.arrayBuffer();
          return r.status === 503;
        }, 'live outage pauses refresh');
        assert.equal(f.calls(), before);
        assert.ok((await l1()).equals(f.colors[1]));
        assert.ok(
          (
            await pg.query('select data from proxy_cache where cache_key=$1', ['100:' + f.url])
          ).rows[0].data.equals(oldPG),
        );
        assert.equal((await https(ctx.fixture, 'GET', tls + '/api/auth/me', f.h)).status, 200);
        blockAll = false;
      }
      await until(
        async () => {
          const r = await fetch(base + f.path('100'), { headers: f.h });
          const bytes = Buffer.from(await r.arrayBuffer());
          return r.status === 200 && bytes.equals(f.colors[1]);
        },
        'verified business connection recovered',
        45000,
      );
      f.green();
      assert.ok((await f.bytes(base, '100', true)).equals(f.colors[2]));
      assert.ok((await l1()).equals(f.colors[2]));
      assert.ok(
        (
          await pg.query('select data from proxy_cache where cache_key=$1', ['100:' + f.url])
        ).rows[0].data.equals(f.colors[2]),
      );
      const calls = f.calls();
      await docker(['restart', id]);
      await until(() => inspect(id).State.Health?.Status === 'healthy', 'ordinary restart', 60000);
      assert.ok((await f.bytes(base, '100')).equals(f.colors[2]));
      assert.equal(f.calls(), calls);
      assert.ok((await f.bytes(base, '300')).equals(f.colors[0]));
      assert.equal(await raw.get('unrelated:business'), 'keep');
      const logs = await docker(['logs', id]);
      assert.equal(logs.includes('redis unavailable, using database cache only'), false);
      t.diagnostic(
        phase +
          ': actual named media connection verified; no PG-only fallback; PG/L1/GET green after recovery and restart; session and other data retained; source=' +
          calls +
          ' transient losses=' +
          losses,
      );
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => proxy.close(() => r()));
    }
  });
