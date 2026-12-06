import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createServer as httpsServer } from 'node:https';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { redisGate } from './redis-gate';
import { Pool } from 'pg';
import { createClient } from 'redis';
import { database, sandbox, until, child } from '../pr2/support';
import { oldTree, start, freePort } from '../pr3a/process';
import { request, check, cookie, password, groups } from '../pr3b/http';

test(
  'legacy red cache, native blue refresh, and legacy restart share coherent owner-separated bytes',
  { timeout: 120000 },
  async (t) => {
    assert.ok(process.env.WEIBO_CHAT_TEST_REDIS_URL);
    const dir = sandbox(t, 'pr3c-cache-'),
      old = oldTree(dir),
      db = await database(t),
      pool = new Pool({ connectionString: db.url });
    const redis = createClient({ url: process.env.WEIBO_CHAT_TEST_REDIS_URL });
    await redis.connect();
    const key = join(dir, 'key'),
      cert = join(dir, 'cert');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        key,
        '-out',
        cert,
        '-days',
        '1',
        '-subj',
        '/CN=fixture.sinaimg.cn',
        '-addext',
        'subjectAltName=DNS:fixture.sinaimg.cn',
      ],
      { stdio: 'ignore' },
    );
    const colors: Buffer[] = [];
    for (const color of ['red', 'blue', 'green']) {
      const path = join(dir, color + '.png');
      execFileSync('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=' + color + ':s=16x16',
        '-frames:v',
        '1',
        path,
      ]);
      colors.push(readFileSync(path));
    }
    let color = 0,
      calls = 0;
    const source = httpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
      calls++;
      res.setHeader('content-type', 'image/png');
      res.end(colors[color]);
    }).listen(0, '127.0.0.1');
    await once(source, 'listening');
    const addr = source.address();
    assert.ok(addr && typeof addr === 'object');
    const sockets = new Set<import('node:stream').Duplex>();
    const proxy = createServer();
    proxy.on('connect', (req, client, head) => {
      assert.equal(req.url, 'fixture.sinaimg.cn:443');
      const remote = connect(addr.port, '127.0.0.1');
      sockets.add(client);
      sockets.add(remote);
      remote.on('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) remote.write(head);
        client.pipe(remote);
        remote.pipe(client);
      });
      remote.on('error', () => client.destroy());
      client.on('error', () => remote.destroy());
      client.on('close', () => remote.destroy());
      remote.on('close', () => client.destroy());
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const pa = proxy.address();
    assert.ok(pa && typeof pa === 'object');
    const preload = join(dir, 'proxy.cjs');
    writeFileSync(
      preload,
      `const u=require(${JSON.stringify(resolve('node_modules/undici'))});const p=new u.ProxyAgent({uri:process.env.HTTPS_PROXY,requestTls:{ca:require('fs').readFileSync(process.env.SSL_CERT_FILE)}});const f=u.fetch;u.fetch=(a,b)=>f(a,{...b,dispatcher:p});globalThis.fetch=u.fetch;u.setGlobalDispatcher(p)`,
    );
    const env = {
      SSL_CERT_FILE: cert,
      HTTPS_PROXY: 'http://127.0.0.1:' + pa.port,
      NODE_EXTRA_CA_CERTS: cert,
      NODE_OPTIONS: '--require ' + preload,
    };
    const cfg = { redisUrl: process.env.WEIBO_CHAT_TEST_REDIS_URL, profilesRootDir: dir };
    try {
      let ts = await start(t, 'ts', dir, old, db.url, await freePort(), [], cfg, env);
      const pw = password();
      const user = async (name: string, account: string) => {
        const reg = await request(ts.base, '/api/auth/register', 'POST', { username: name, password: pw });
        check(reg, 201);
        const h = { cookie: cookie(reg) };
        check(
          await request(
            ts.base,
            '/api/admin/accounts',
            'POST',
            { accountId: account, profileDir: dir + '/' + account },
            h,
          ),
          200,
        );
        return h;
      };
      const a = await user('alice', '100'),
        b = await user('bob', '300');
      const url = 'https://fixture.sinaimg.cn/' + db.name + '.png';
      const path = (account: string) =>
        '/api/ui/assets/proxy?' + new URLSearchParams({ accountId: account, url });
      const get = async (base: string, account: string, h: Record<string, string>, refresh = false) => {
        const res = await fetch(base + path(account) + (refresh ? '&refresh=1' : ''), { headers: h });
        assert.equal(res.status, 200);
        return Buffer.from(await res.arrayBuffer());
      };
      assert.ok((await get(ts.base, '100', a)).equals(colors[0]));
      assert.ok((await get(ts.base, '300', b)).equals(colors[0]));
      const cacheKey = (a: string) => 'proxy_cache:' + a + ':' + url;
      await until(async () => Boolean(await redis.get(cacheKey('100'))), 'legacy L1 saved');
      await ts.stop();
      const go = await start(
        t,
        'go',
        dir,
        dir,
        db.url,
        await freePort(),
        ['-groups', groups[1] + ',media'],
        cfg,
        env,
      );
      color = 1;
      assert.ok((await get(go.base, '100', a, true)).equals(colors[1]));
      await go.stop();
      assert.ok(
        (
          await pool.query('select data from proxy_cache where cache_key=$1', ['100:' + url])
        ).rows[0].data.equals(colors[1]),
      );
      assert.ok(Buffer.from(JSON.parse((await redis.get(cacheKey('100')))!).d, 'base64').equals(colors[1]));
      ts = await start(t, 'ts', dir, old, db.url, await freePort(), [], cfg, env);
      assert.ok((await get(ts.base, '100', a)).equals(colors[1]));
      assert.ok((await get(ts.base, '300', b)).equals(colors[0]));
      assert.equal(calls, 3);
      await ts.stop();
      const relay = await redisGate(process.env.WEIBO_CHAT_TEST_REDIS_URL!);
      try {
        for (const mode of [
          'one-process',
          'two-process',
          'publication-timeout',
          'invalidation-timeout',
        ] as const) {
          if (process.env.WEIBO_3C_CACHE_CASE && process.env.WEIBO_3C_CACHE_CASE !== mode) continue;
          const opts = {
            ...cfg,
            redisUrl: relay.url,
            redisConnectTimeoutMs: mode.endsWith('timeout') ? 300 : 10000,
          };
          const first = await start(
            t,
            'go',
            dir,
            dir,
            db.url,
            await freePort(),
            ['-groups', groups[1] + ',media'],
            opts,
            env,
          );
          const second =
            mode === 'one-process'
              ? first
              : await start(
                  t,
                  'go',
                  dir,
                  dir,
                  db.url,
                  await freePort(),
                  ['-groups', groups[1] + ',media'],
                  opts,
                  env,
                );
          if (mode === 'two-process') {
            const probe = child(
              resolve(process.env.WEIBO_CHAT_TEST_VIEWER_BIN || 'dist/bin/weibogroup-viewer'),
              ['-retire-media-generation', '-config', join(dir, 'go-' + new URL(first.base).port + '.json')],
              dir,
              {},
            );
            const result = await probe.done;
            assert.equal(result.code, 1);
            assert.match(result.stderr, /media writers are still active/);
          }
          const prior: number = calls;
          const previousData: Buffer = (
            await pool.query('select data from proxy_cache where cache_key=$1', ['100:' + url])
          ).rows[0].data;
          color = 1;
          relay.arm((parts) =>
            mode === 'invalidation-timeout'
              ? parts[0]?.toString().toUpperCase() === 'EVAL' &&
                parts[1]?.toString().includes("redis.call('DEL'")
              : parts.some((part) => part.includes(Buffer.from(colors[1].toString('base64')))),
          );
          const refresh = fetch(first.base + path('100') + '&refresh=1', { headers: a });
          await until(() => relay.held, 'earlier publication delayed');
          assert.ok(
            (
              await pool.query('select data from proxy_cache where cache_key=$1', ['100:' + url])
            ).rows[0].data.equals(mode === 'invalidation-timeout' ? previousData : colors[1]),
          );
          if (mode.endsWith('timeout')) {
            const failed = await refresh;
            assert.equal(failed.status, 503);
            await failed.arrayBuffer();
          }
          color = 2;
          assert.ok((await get(second.base, '100', a, true)).equals(colors[2]));
          await relay.release();
          if (!mode.endsWith('timeout')) {
            const done = await refresh;
            assert.equal(done.status, 200);
            assert.ok(Buffer.from(await done.arrayBuffer()).equals(colors[1]));
          }
          // release waits for Redis to answer the delayed command, including after HTTP timeout.
          assert.ok(
            (
              await pool.query('select data from proxy_cache where cache_key=$1', ['100:' + url])
            ).rows[0].data.equals(colors[2]),
            mode + ' PG final',
          );
          assert.ok(
            Buffer.from(JSON.parse((await redis.get(cacheKey('100')))!).d, 'base64').equals(colors[2]),
            mode + ' Redis final',
          );
          assert.equal(calls, prior + 2);
          t.diagnostic(
            mode +
              ': first ' +
              (mode.endsWith('timeout') ? '503' : '200') +
              ', second 200; PG/Redis green, two origin requests',
          );
          await first.stop();
          if (second !== first) await second.stop();
          ts = await start(t, 'ts', dir, old, db.url, await freePort(), [], cfg, env);
          assert.ok((await get(ts.base, '100', a)).equals(colors[2]));
          assert.ok((await get(ts.base, '300', b)).equals(colors[0]));
          assert.equal(calls, prior + 2);
          await ts.stop();
        }
      } finally {
        await relay.close();
      }
    } finally {
      await pool.end();
      await redis.quit();
      for (const socket of sockets) socket.destroy();
      await Promise.all([
        new Promise<void>((r) => proxy.close(() => r())),
        new Promise<void>((r) => source.close(() => r())),
      ]);
    }
  },
);
