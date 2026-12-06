// Real opt-in Compose handback. Each project owns its PG, Redis, volumes,
// certificates and loopback-only ports. The in-place test drives the actual
// docker/handback.sh flow against a running native Viewer and nginx; the
// cold-start test boots the overlay from scratch. Run after building the
// static Viewer.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { connect as tcpConnect } from 'node:net';
import { createClient } from 'redis';
import { redisGate } from '../../pr3c/redis-gate';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { type IncomingHttpHeaders, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { type TestContext, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';

import { sandbox, until } from '../../pr2/support';
import { request, check, cookie, password, displayedPurge } from '../http';

import { buildFixture, handback, inspect, noLegacy, https, record } from './retirement-fixture';
export async function mediaFixture(t: TestContext) {
  let cleanup = async () => {};
  t.after(() => cleanup());
  const ctx = buildFixture(t),
    candidate = ctx.fixture.binary,
    invalidation = false;
  const arun = async (files: string[], ...args: string[]) => {
    const child = spawn(
      'docker',
      ['compose', '-p', ctx.project, ...files.flatMap((f) => ['-f', f]), ...args],
      { env: ctx.fixture.env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '';
    child.stdout.on('data', (c) => (output += c));
    child.stderr.on('data', (c) => (output += c));
    const [code] = await once(child, 'close');
    assert.equal(code, 0, output);
  };

  const previousRoot = join(ctx.dir, 'previous');
  mkdirSync(previousRoot);
  execFileSync('tar', ['-xf', '-', '-C', previousRoot], {
    input: execFileSync('git', ['archive', 'ad5cc9750f407b0b7a289700441d0fc91a84c171'], {
      maxBuffer: 64 * 1024 * 1024,
    }),
  });
  const previous = join(ctx.dir, 'viewer-previous');
  execFileSync('go', ['build', '-trimpath', '-o', previous, './cmd/weibogroup-viewer'], {
    cwd: previousRoot,
    env: { ...process.env, CGO_ENABLED: '0' },
    stdio: 'pipe',
  });
  ctx.fixture.env.WG_HANDBACK_BINARY = previous;
  ctx.fixture.env.WG_VIEWER_GROUPS =
    'identity,account-management,directory,health,static,docs,messages,history,unread,media';
  const native = [ctx.root, ...ctx.native],
    guarded = [ctx.root, ctx.overlay, ctx.yaml];
  ctx.run(native, 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'postgres', 'redis');
  const pg = new Pool({
    connectionString:
      'postgres://postgres:postgres@' + ctx.run(native, 'port', 'postgres', '5432') + '/weibogroup',
  });
  const bridge = JSON.parse(
    execFileSync('docker', ['network', 'inspect', 'bridge', '-f', '{{json .IPAM.Config}}'], {
      encoding: 'utf8',
    }),
  )[0].Gateway;
  // The relay binds only the local Docker bridge; its target is the project's
  // private Redis. Provider HTTPS remains on loopback behind the CONNECT relay.
  const redisId = ctx.run(native, 'ps', '-q', 'redis'),
    redisNet = inspect(redisId).NetworkSettings.Networks[ctx.project + '_default'].IPAddress;
  const redisURL = 'redis://' + redisNet + ':6379',
    raw = createClient({ url: redisURL });
  await raw.connect();
  const relay = await redisGate(redisURL, bridge);
  const fixtures = join(ctx.dir, 'provider');
  mkdirSync(fixtures);
  const cert = join(fixtures, 'cert.pem'),
    key = join(fixtures, 'key.pem');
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
    const file = join(fixtures, color + '.png');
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
      file,
    ]);
    colors.push(readFileSync(file));
  }
  let color = 0,
    calls = 0;
  const source = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_q, res) => {
    calls++;
    if (_q.url?.includes('review-range.mp4')) {
      assert.equal(_q.headers.range, 'bytes=1-3');
      res.setHeader('content-type', 'video/mp4');
      res.setHeader('accept-ranges', 'bytes');
      res.statusCode = 206;
      res.setHeader('content-range', 'bytes 1-3/8');
      res.end(Buffer.from([17, 34, 51]));
      return;
    }
    res.setHeader('content-type', 'image/png');
    res.end(colors[color]);
  }).listen(0, '127.0.0.1');
  await once(source, 'listening');
  const sa = source.address();
  assert.ok(sa && typeof sa === 'object');
  const tunnels = new Set<import('node:stream').Duplex>();
  const proxy = createHttpServer();
  proxy.on('connect', (req, client, head) => {
    assert.equal(req.url, 'fixture.sinaimg.cn:443');
    const remote = tcpConnect(sa.port, '127.0.0.1');
    tunnels.add(client);
    tunnels.add(remote);
    remote.on('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) remote.write(head);
      client.pipe(remote);
      remote.pipe(client);
    });
    remote.on('error', () => client.destroy());
    client.on('error', () => remote.destroy());
    remote.on('close', () => client.destroy());
    client.on('close', () => remote.destroy());
  });
  proxy.listen(0, bridge);
  await once(proxy, 'listening');
  const pa = proxy.address();
  assert.ok(pa && typeof pa === 'object');
  writeFileSync(
    join(fixtures, 'proxy.cjs'),
    `const u=require('/app/node_modules/undici');const p=new u.ProxyAgent({uri:process.env.HTTPS_PROXY,requestTls:{ca:require('fs').readFileSync(process.env.SSL_CERT_FILE)}});const f=u.fetch;u.fetch=(a,b)=>new URL(String(a)).hostname==='fixture.sinaimg.cn'?f(a,{...b,dispatcher:p}):f(a,b);globalThis.fetch=u.fetch`,
  );
  const transport = join(ctx.dir, 'transport.yaml'),
    environment = {
      HTTPS_PROXY: 'http://' + bridge + ':' + pa.port,
      SSL_CERT_FILE: '/fixture/cert.pem',
      NODE_EXTRA_CA_CERTS: '/fixture/cert.pem',
      NODE_OPTIONS: '--require /fixture/proxy.cjs',
    };
  writeFileSync(
    transport,
    'services:\n' +
      ['viewer', 'viewer-rollback']
        .map(
          (name) =>
            '  ' +
            name +
            ':\n    volumes: ' +
            JSON.stringify([fixtures + ':/fixture:ro']) +
            '\n    environment: ' +
            JSON.stringify(environment) +
            '\n',
        )
        .join(''),
  );
  const cfg = JSON.parse(readFileSync(ctx.config, 'utf8'));
  cfg.redisUrl = relay.url;
  cfg.redisConnectTimeoutMs = 300;
  writeFileSync(ctx.config, JSON.stringify(cfg));
  cleanup = async () => {
    await pg.end();
    raw.destroy();
    await relay.close();
    for (const s of tunnels) s.destroy();
    await Promise.all([
      new Promise<void>((r) => proxy.close(() => r())),
      new Promise<void>((r) => source.close(() => r())),
    ]);
  };
  await arun(
    [...native, transport],
    'up',
    '-d',
    '--pull',
    'never',
    '--no-build',
    '--wait',
    'viewer',
    'nginx',
  );
  const direct = 'http://' + ctx.run(native, 'port', 'viewer', '8787');
  const reg = await request(direct, '/api/auth/register', 'POST', {
    username: 'cache-owner',
    password: password(),
  });
  check(reg, 201);
  const h = { cookie: cookie(reg) };
  for (const id of ['100', '300'])
    check(
      await request(
        direct,
        '/api/admin/accounts',
        'POST',
        { accountId: id, profileDir: ctx.profiles + '/' + id },
        h,
      ),
      200,
    );
  const initialURL = 'https://fixture.sinaimg.cn/' + ctx.project + '.png';
  let url = initialURL;
  const path = (id: string, refresh = false) =>
    '/api/ui/assets/proxy?' +
    new URLSearchParams({
      accountId: id,
      url: id === '100' ? url : initialURL,
      ...(refresh ? { refresh: '1' } : {}),
    });
  const bytes = async (base: string, id: string, refresh = false) => {
    const response = await fetch(base + path(id, refresh), { headers: h });
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  };
  for (const id of ['100', '300']) assert.ok((await bytes(direct, id)).equals(colors[0]));
  const untouched = 'proxy_cache_fence:100:https://other-application.test/keep.png';
  await raw.set(untouched, 'other-app');
  await raw.set('unrelated:business', 'keep');
  color = 1;
  if (invalidation) url += '-first.png';
  relay.arm((parts) =>
    invalidation
      ? parts[0]?.toString().toUpperCase() === 'EVAL' && parts[1]?.toString().includes("redis.call('DEL'")
      : parts.some((part) => part.includes(Buffer.from(colors[1].toString('base64')))),
  );
  const delayed = fetch(direct + path('100', true), { headers: h });
  await until(() => relay.held, 'old publication queued');
  assert.equal((await delayed).status, 503);
  const prior = (await pg.query('select data from proxy_cache where cache_key=$1', ['100:' + url])).rows[0];
  if (invalidation) assert.equal(prior, undefined);
  else assert.ok(prior.data.equals(colors[1]));
  // Old writers cannot prove their in-memory Redis configuration. They must
  // be drained/upgraded first, while their delayed Redis command remains held.
  ctx.fixture.env.WG_HANDBACK_BINARY = candidate;
  const unsupported = await handback(ctx, [transport]).done;
  assert.notEqual(unsupported.code, 0);
  assert.doesNotMatch(unsupported.text, /draining:/);
  const oldWriter = ctx.run(native, 'ps', '-q', 'viewer');
  await arun([...native, transport], 'stop', '--timeout', '-1', 'nginx', 'viewer');
  assert.equal(inspect(oldWriter).State.ExitCode, 0);
  ctx.fixture.env.WG_HANDBACK_BINARY = candidate;
  await arun(
    [...native, transport],
    'up',
    '-d',
    '--pull',
    'never',
    '--no-build',
    '--force-recreate',
    '--wait',
    'viewer',
    'nginx',
  );
  const nativeID = ctx.run(native, 'ps', '-q', 'viewer'),
    nativeNginx = ctx.run(native, 'ps', '-q', 'nginx'),
    nativeTLS = 'https://' + ctx.run(native, 'port', 'nginx', '8443');

  const master = (await raw.keys('proxy_cache_generation:*')).find((k) => !k.endsWith(':retirement'))!;
  const digest = async () =>
    (
      await pg.query(
        "select md5(string_agg(to_jsonb(t)::text,'' order by cache_key)) digest from proxy_cache t",
      )
    ).rows[0].digest;
  const seed = async () => {
    await pg.query(
      "insert into proxy_cache(cache_key,content_type,data,expires_at) select '100:review-'||lpad(i::text,5,'0'),'image/png',$1,null from generate_series(1,3199) i",
      [colors[0]],
    );
    return (await pg.query('select cache_key from proxy_cache order by cache_key')).rows.map(
      (r) => r.cache_key,
    ) as string[];
  };
  return {
    ctx,
    candidate,
    native,
    guarded,
    transport,
    fixtures,
    cfg,
    pg,
    raw,
    relay,
    bridge,
    redisURL,
    h,
    colors,
    url,
    path,
    bytes,
    arun,
    master,
    digest,
    seed,
    green() {
      color = 2;
    },
    calls: () => calls,
    nativeID,
    nativeNginx,
  };
}
