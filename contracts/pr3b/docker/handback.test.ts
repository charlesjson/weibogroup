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
import { chromium, type Page } from 'playwright';
import { sandbox, until } from '../../pr2/support';
import { request, check, cookie, password, displayedPurge } from '../http';

interface HttpsReply {
  status: number | undefined;
  headers: IncomingHttpHeaders;
  cookies: string[];
  text: string;
}

interface Fixture {
  cert: string;
  image: string;
  binary: string;
  env: NodeJS.ProcessEnv;
}

function buildFixture(
  t: TestContext,
  sourceRoot = resolve('.'),
  nativeBinary?: string,
  namedProfiles = false,
  httpsPort = '',
) {
  // Compose must tear down before the shared sandbox removes the fixtures:
  // this hook is registered before sandbox() registers its own removal.
  let teardown: (() => void) | undefined;
  t.after(() => teardown?.());
  const dir = sandbox(t, 'pr3b-compose-'),
    project = 'wg-test-' + randomUUID().slice(0, 8),
    certs = join(dir, 'certs'),
    profiles = join(dir, 'profiles');
  mkdirSync(certs);
  mkdirSync(profiles);
  for (const name of ['config', 'data', 'logs']) mkdirSync(join(dir, name));
  const cert = join(certs, 'server.crt');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      join(certs, 'server.key'),
      '-out',
      cert,
    ],
    { stdio: 'pipe' },
  );
  const image = process.env.WG_ROLLBACK_VIEWER_IMAGE || 'weibogroup-viewer:go-api-4562a69811a3';
  const binary = resolve(
    nativeBinary || process.env.WEIBO_CHAT_TEST_STATIC_VIEWER_BIN || 'dist/bin/weibogroup-viewer-static',
  );
  const fixture: Fixture = {
    cert,
    image,
    binary,
    env: {
      ...process.env,
      WG_HANDBACK_STATE_DIR: join(dir, 'handoff-state'),
      WG_HANDBACK_BINARY: binary,
      WG_ROLLBACK_VIEWER_IMAGE: image,
      WG_VIEWER_RUNTIME_IMAGE: image,
      WG_VIEWER_UID: String(process.getuid!()),
      WG_VIEWER_GID: String(process.getgid!()),
      WG_VIEWER_CONFIG_DIR: join(dir, 'config'),
      WG_VIEWER_DATA_DIR: join(dir, 'data'),
      WG_VIEWER_LOG_DIR: join(dir, 'logs'),
      WG_VIEWER_PUBLIC_DIR: join(sourceRoot, 'public'),
      WG_VIEWER_DOCS_DIR: join(sourceRoot, 'dist/viewer-docs'),
    },
  };
  const config = join(dir, 'config', 'config.yaml'),
    yaml = join(dir, 'handback.yaml');
  const mounts = namedProfiles ? [] : [profiles + ':' + profiles];
  const profilesRootDir = namedProfiles ? '/app/profiles' : profiles;
  const settings = {
    WEIBOGROUP_EDITION: 'standalone',
    WEIBO_PROFILES_DIR: profilesRootDir,
    LOG_DIR: '/tmp/logs',
    REGISTRATION_ENABLED: 'true',
    WG_HANDOFF_LITERAL: 'before$$after',
  };
  // Resource overrides only: the shipped overlays own process and asset setup.
  writeFileSync(
    yaml,
    `services:
  postgres:
    ports: !override ["127.0.0.1::5432"]
  redis:
    image: redis:7.4-alpine
  viewer:
    ports: !override ["127.0.0.1::8787"]
    volumes: ${JSON.stringify(mounts)}
    environment: ${JSON.stringify(settings)}
  viewer-rollback:
    image: \${WG_ROLLBACK_VIEWER_IMAGE}
    build: !reset null
    ports: !reset []
    volumes: ${JSON.stringify(mounts)}
    environment: ${JSON.stringify(settings)}
  nginx:
    ports: !override ["127.0.0.1:${httpsPort}:8443"]
    volumes: !override ${JSON.stringify([join(sourceRoot, 'nginx/nginx.conf') + ':/etc/nginx/conf.d/default.conf:ro', certs + ':/etc/nginx/certs:ro'])}
`,
  );
  writeFileSync(
    config,
    JSON.stringify({
      webPort: 8787,
      databaseUrl: 'postgres://postgres:postgres@postgres:5432/weibogroup',
      redisUrl: 'redis://redis:6379',
      profilesRootDir,
      llm: { protocol: 'responses' },
      registrationEnabled: true,
    }),
  );
  const run = (files: string[], ...args: string[]) =>
    execFileSync('docker', ['compose', '-p', project, ...files.flatMap((f) => ['-f', f]), ...args], {
      env: fixture.env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const root = join(sourceRoot, 'docker-compose.yml');
  const overlay = join(sourceRoot, 'docker/compose.viewer-handback.yaml');
  // Include the overlay so its dedicated network is always removed too.
  teardown = () => run([root, overlay, yaml], 'down', '--volumes', '--remove-orphans', '--timeout', '15');
  return {
    project,
    profiles,
    cert,
    fixture,
    native: [join(sourceRoot, 'docker/compose.viewer-native.yaml'), yaml],
    yaml,
    run,
    root,
    overlay,
    dir,
    config,
  };
}

// Attribute order in Set-Cookie is not fixed; match the Secure attribute itself.
function secureSession(cookies: string[]): string | undefined {
  return cookies.find((c: string) => {
    const [name, ...attributes] = c.split(';');
    return name.trim().startsWith('wg_session=') && attributes.some((a) => a.trim() === 'Secure');
  });
}

const https = (
  fixture: Fixture,
  method: string,
  url: string,
  headers: Record<string, string>,
  body?: string,
) =>
  new Promise<HttpsReply>((resolve, reject) => {
    const req = httpsRequest(new URL(url), { method, headers, ca: readFileSync(fixture.cert) }, (res) => {
      let text = '';
      res.on('data', (s: string) => (text += s));
      res.on('end', () => {
        const setCookies = res.headers['set-cookie'] ?? [];
        resolve({ status: res.statusCode, headers: res.headers, cookies: setCookies, text });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });

const wsStatus = (fixture: Fixture, port: string, origin: string, cookieHeader: string) =>
  new Promise<number>((resolve, reject) => {
    const socket = tlsConnect(
      { host: '127.0.0.1', port: Number(port), ca: readFileSync(fixture.cert) },
      () => {
        socket.write(
          'GET /ws HTTP/1.1\r\n' +
            'Host: 127.0.0.1:' +
            port +
            '\r\n' +
            'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n' +
            'Origin: ' +
            origin +
            '\r\nCookie: ' +
            cookieHeader +
            '\r\n\r\n',
        );
      },
    );
    // A guarded upper bound only: success resolves on the first response byte.
    socket.setTimeout(15000, () => {
      socket.destroy();
      reject(new Error('websocket handshake timed out'));
    });
    socket.setEncoding('utf8');
    socket.once('data', (head: string) => {
      resolve(Number(head.split(' ', 3)[1]));
      socket.destroy();
    });
    socket.once('error', reject);
  });

// Observe the browser's real handshake; no Origin/Cookie header injection.
async function browserHandshake(page: Page, target?: string) {
  const tag = randomUUID(),
    cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  let requestId = '',
    origin = '';
  cdp.on('Network.webSocketCreated', (event) => {
    if (new URL(event.url).searchParams.get('handback-browser') === tag) requestId = event.requestId;
  });
  cdp.on('Network.webSocketWillSendHandshakeRequest', (event) => {
    if (event.requestId === requestId)
      origin = String(event.request.headers.Origin || event.request.headers.origin || '');
  });
  const response = Promise.withResolvers<{ status: number; origin: string }>();
  // Bound external Chromium/CDP I/O only; success resolves on its real event.
  // Fake timers cannot advance the browser process or the Docker connection.
  const deadline = AbortSignal.timeout(15000);
  const abort = () => response.reject(new Error('browser WebSocket handshake not observed'));
  deadline.addEventListener('abort', abort, { once: true });
  cdp.on('Network.webSocketHandshakeResponseReceived', (event) => {
    if (event.requestId === requestId) response.resolve({ status: event.response.status, origin });
  });
  // Chromium reports rejected upgrades here instead of emitting a response event.
  cdp.on('Network.webSocketFrameError', (event) => {
    if (event.requestId !== requestId) return;
    const status = /Unexpected response code: (\d{3})$/.exec(event.errorMessage);
    if (status) response.resolve({ status: Number(status[1]), origin });
    else response.reject(new Error(event.errorMessage));
  });
  try {
    const [handshake, opened] = await Promise.all([
      response.promise,
      page.evaluate(
        ({ tag, target }) => {
          const { promise, resolve } = Promise.withResolvers<boolean>();
          const url = new URL('/ws', target || location.href);
          url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
          url.searchParams.set('handback-browser', tag);
          const socket = new WebSocket(url);
          socket.onopen = () => {
            socket.close();
            resolve(true);
          };
          socket.onerror = () => {
            socket.close();
            resolve(false);
          };
          return promise;
        },
        { tag, target },
      ),
    ]);
    assert.equal(handshake.origin, await page.evaluate(() => location.origin));
    return { ...handshake, opened };
  } finally {
    deadline.removeEventListener('abort', abort);
    await cdp.detach();
  }
}

// Only non-sensitive configuration and actual resource access leave the process.
const protocolFacts = `const fs=require('node:fs'),path='/app/rpc/analysis.proto';
  const result={uid:process.getuid(),analysis:Boolean(process.env.AI_ANALYSIS_SOCKET)};
  try { const bytes=fs.readFileSync(path); result.sha256=require('node:crypto').createHash('sha256').update(bytes).digest('hex');
    result.method=require('@grpc/proto-loader').loadSync(path)['weibogroup.analysis.Analysis'].Submit.path;
    result.mode=(fs.statSync(path).mode & 511).toString(8);
    try { fs.accessSync(path,fs.constants.W_OK); result.writable=true; } catch { result.writable=false; }
  } catch(error) { result.error=error.code; } console.log(JSON.stringify(result));`;
const analysisProtocolSHA256 = '705ef5c2369d19d824871ea64515f89b9b66351d9f1e507c2819f074c0cc21d5';

test(
  'the in-place handback flow keeps one guarded public entry and a private writer',
  { timeout: 480000 },
  async (t) => {
    const ctx = buildFixture(t);
    const { run, root, overlay, native, yaml, fixture } = ctx;
    const files = [root, overlay, yaml];
    run([root, ...native], 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'postgres', 'redis');
    const dsn =
        'postgres://postgres:postgres@' + run([root, ...native], 'port', 'postgres', '5432') + '/weibogroup',
      pg = new Pool({ connectionString: dsn });
    try {
      run([root, ...native], 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'viewer', 'nginx');
      const direct = 'http://' + run([root, ...native], 'port', 'viewer', '8787');
      const registration = await request(direct, '/api/auth/register', 'POST', {
        username: 'owner',
        password: password(),
      });
      check(registration, 201);
      const h = { cookie: cookie(registration) },
        id = 'same',
        route = '/api/admin/accounts/' + id,
        path = join(ctx.profiles, id);
      check(
        await request(direct, '/api/admin/accounts', 'POST', { accountId: id, profileDir: path }, h),
        200,
      );
      mkdirSync(path);
      writeFileSync(join(path, 'contents'), 'original');
      await pg.query("insert into groups(account_id,group_id,name,updated_at) values($1,'7','original',1)", [
        id,
      ]);
      await pg.query(
        "insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) values($1,'7','9007199254740993',1,'original','{}',1,1)",
        [id],
      );
      check(await request(direct, route + '/archive', 'POST', undefined, h), 200);
      const confirmed = await displayedPurge(direct, id, h);
      check(await request(direct, route, 'DELETE', undefined, confirmed), 200);
      assert.deepEqual(
        (await pg.query('select settled,result is not null committed from viewer_account_purges')).rows,
        [{ settled: true, committed: true }],
      );

      // The real in-place handback: same project, running native Viewer and
      // nginx, drained and switched by the repository script.
      const runScript = (extra: NodeJS.ProcessEnv = {}) =>
        execFileSync('sh', [resolve('docker/handback.sh')], {
          env: {
            ...fixture.env,
            COMPOSE_FILE: files.join(':'),
            COMPOSE_PROJECT_NAME: ctx.project,
            ...extra,
          },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      const script = runScript();
      assert.match(script, /drained viewer [0-9a-f]+ wait=0 exit=0/);
      assert.match(script, /handback complete/);

      const viewerPort = () => run(files, 'port', 'viewer', '8787').split(':')[1];
      // docker reassigns dynamic published ports across restarts; re-read it
      // whenever nginx or the guard is restarted or recreated.
      const nginxPort = () => run(files, 'port', 'nginx', '8443').split(':')[1];
      const tlsBase = () => 'https://127.0.0.1:' + nginxPort();
      const inspect = (cid: string, format: string) =>
        execFileSync('docker', ['inspect', '-f', format, cid], { encoding: 'utf8' }).trim();
      const nginxId = run(files, 'ps', '-q', 'nginx'),
        rollbackId = run(files, 'ps', '-q', 'viewer-rollback');
      // nginx shares only the dedicated handback network; the private writer
      // is unreachable from it by name or address.
      assert.deepEqual(
        Object.keys(JSON.parse(inspect(nginxId, '{{json .NetworkSettings.Networks}}'))).sort(),
        [ctx.project + '_handback'],
      );
      const rollbackNets = JSON.parse(inspect(rollbackId, '{{json .NetworkSettings.Networks}}'));
      assert.ok(Object.keys(rollbackNets).includes(ctx.project + '_default'));
      assert.ok(!Object.keys(rollbackNets).includes(ctx.project + '_handback'));
      assert.deepEqual(JSON.parse(inspect(rollbackId, '{{json .NetworkSettings.Ports}}')), {});
      const resolved = execFileSync('docker', ['exec', nginxId, 'getent', 'ahostsv4', 'viewer'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      const resolvedIp = resolved.split(/\s+/)[0];
      const viewerNets = JSON.parse(
        inspect(run(files, 'ps', '-q', 'viewer'), '{{json .NetworkSettings.Networks}}'),
      );
      assert.equal(resolvedIp, viewerNets[ctx.project + '_handback'].IPAddress);
      assert.notEqual(resolvedIp, rollbackNets[ctx.project + '_default'].IPAddress);
      const sockets = execFileSync('docker', ['exec', nginxId, 'cat', '/proc/net/tcp'], { encoding: 'utf8' });
      const upstreamHex =
        resolvedIp
          .split('.')
          .reverse()
          .map((n) => Number(n).toString(16).padStart(2, '0'))
          .join('')
          .toUpperCase() + ':2253';
      assert.ok(
        sockets.split('\n').some((line) => {
          const fields = line.trim().split(/\s+/);
          return fields[2] === upstreamHex && fields[3] === '01';
        }),
        'nginx has an established connection to the actual guard',
      );

      const privateIP = rollbackNets[ctx.project + '_default'].IPAddress;
      assert.throws(() =>
        execFileSync(
          'docker',
          [
            'exec',
            nginxId,
            'wget',
            '-q',
            '-T',
            '2',
            '-O',
            '-',
            'http://' + privateIP + ':8787/api/auth/status',
          ],
          { stdio: 'pipe' },
        ),
      );
      const upstreamConfig = execFileSync('docker', ['exec', nginxId, 'nginx', '-T'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.match(upstreamConfig, /server viewer:8787/);
      t.diagnostic(
        'nginx actual upstream=' +
          resolvedIp +
          '; private writer=' +
          privateIP +
          ' is unreachable; DNS AAAA alone is not routing evidence',
      );

      // The replacement is written through the actual HTTPS entry.
      const replacement = await https(
        fixture,
        'POST',
        tlsBase() + '/api/admin/accounts',
        { cookie: h.cookie, 'content-type': 'application/json' },
        JSON.stringify({ accountId: id, label: 'replacement', profileDir: path }),
      );
      assert.equal(replacement.status, 200);
      mkdirSync(path);
      writeFileSync(join(path, 'contents'), 'replacement');
      await pg.query(
        "insert into groups(account_id,group_id,name,updated_at) values($1,'7','replacement',1)",
        [id],
      );
      await pg.query(
        "insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) values($1,'7','9007199254740993',1,'replacement','{}',1,1)",
        [id],
      );
      assert.equal(
        (await https(fixture, 'POST', tlsBase() + route + '/archive', { cookie: h.cookie })).status,
        200,
      );
      const snapshot = async () => ({
        rows: (
          await pg.query(
            'select a.label,m.content,g.name,a.archived_at is not null archived from accounts a join groups g using(account_id) join messages m using(account_id,group_id) where account_id=$1',
            [id],
          )
        ).rows,
        bytes: readFileSync(join(path, 'contents'), 'utf8'),
        receipts: (await pg.query('select settled,result is not null committed from viewer_account_purges'))
          .rows,
      });
      const saved = await snapshot();
      assert.deepEqual(saved.rows, [
        { label: 'replacement', content: 'replacement', name: 'replacement', archived: true },
      ]);

      // Both published entries close permanent deletion during handback.
      for (const auth of [h, confirmed]) {
        assert.equal(
          check(await request('http://127.0.0.1:' + viewerPort(), route, 'DELETE', undefined, auth), 503)
            .code,
          'ACCOUNT_PURGE_UNAVAILABLE',
        );
        const tlsReply = await https(fixture, 'DELETE', tlsBase() + route, auth);
        assert.equal(tlsReply.status, 503);
        assert.equal(JSON.parse(tlsReply.text).code, 'ACCOUNT_PURGE_UNAVAILABLE');
      }
      assert.deepEqual(await snapshot(), saved);
      assert.equal(
        (await https(fixture, 'GET', tlsBase() + '/api/auth/me', { cookie: h.cookie })).status,
        200,
      );

      // The reviewer's bare overlay command cannot bypass the guard either.
      run(files, 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'nginx');
      const misuse = await https(fixture, 'DELETE', tlsBase() + route, { cookie: h.cookie });
      assert.equal(misuse.status, 503);
      assert.equal(JSON.parse(misuse.text).code, 'ACCOUNT_PURGE_UNAVAILABLE');
      assert.deepEqual(await snapshot(), saved);

      // Default trusted ingress: Secure sessions, real attribution, same-origin
      // WebSocket, and no trust for direct or spoofed requests.
      const gateway = JSON.parse(
        execFileSync(
          'docker',
          ['network', 'inspect', ctx.project + '_handback', '-f', '{{json .IPAM.Config}}'],
          { encoding: 'utf8' },
        ),
      )[0].Gateway as string;
      const login = await https(
        fixture,
        'POST',
        tlsBase() + '/api/auth/login',
        { 'content-type': 'application/json' },
        JSON.stringify({ username: 'owner', password: 'wrong-password-for-audit' }),
      );
      assert.equal(login.status, 401);
      const auditIp = async (username: string) =>
        (
          await pg.query(
            "select ip_address from security_audit_events where action='user.login' and detail_json->>'username'=$1 order by id desc limit 1",
            [username],
          )
        ).rows[0].ip_address;
      assert.equal(await auditIp('owner'), gateway);
      const registered = await https(
        fixture,
        'POST',
        tlsBase() + '/api/auth/register',
        { 'content-type': 'application/json' },
        JSON.stringify({ username: 'httpsuser', password: password() }),
      );
      assert.equal(registered.status, 201);
      const secureCookie = secureSession(registered.cookies);
      assert.ok(secureCookie, 'HTTPS session cookie must carry Secure');
      const session = secureCookie.split(';')[0];
      assert.equal(await wsStatus(fixture, nginxPort(), tlsBase(), session), 101);
      assert.equal(await wsStatus(fixture, nginxPort(), 'https://example.test', session), 403);
      // Direct connection and spoofed forwarded headers keep the old rules.
      check(
        await request(
          'http://127.0.0.1:' + viewerPort(),
          '/api/auth/login',
          'POST',
          { username: 'spoof', password: 'wrong-password-for-audit' },
          { ...h, 'X-Forwarded-For': '9.9.9.9' },
        ),
        401,
      );
      check(
        await request(
          'http://127.0.0.1:' + viewerPort(),
          '/api/auth/login',
          'POST',
          {
            username: 'direct',
            password: 'wrong-password-for-audit',
          },
          h,
        ),
        401,
      );
      assert.equal(await auditIp('spoof'), await auditIp('direct'));
      assert.notEqual(await auditIp('spoof'), '9.9.9.9');
      assert.notEqual(await auditIp('spoof'), '10.213.7.5');
      const directRegister = await request('http://127.0.0.1:' + viewerPort(), '/api/auth/register', 'POST', {
        username: 'plainuser',
        password: password(),
      });
      check(directRegister, 201);
      assert.ok(directRegister.cookies.every((c) => !c.includes('Secure')));

      // nginx restart and guard rebuild keep the trusted topology correct.
      run(files, 'restart', 'nginx');
      // A restarted nginx needs a moment before its listener and published
      // port answer again; wait for the real service, not a fixed delay.
      await until(async () => {
        try {
          return (await https(fixture, 'GET', tlsBase() + '/api/auth/status', {})).status === 200;
        } catch {
          return false;
        }
      }, 'nginx to serve after restart');
      const again = await https(
        fixture,
        'POST',
        tlsBase() + '/api/auth/register',
        { 'content-type': 'application/json' },
        JSON.stringify({ username: 'httpsuser2', password: password() }),
      );
      assert.equal(again.status, 201);
      const secureAgain = secureSession(again.cookies);
      assert.ok(secureAgain, 'HTTPS session cookie must carry Secure after restart');
      const againSession = secureAgain.split(';')[0];
      assert.equal(await wsStatus(fixture, nginxPort(), tlsBase(), againSession), 101);
      run(files, 'up', '-d', '--pull', 'never', '--no-build', '--force-recreate', '--wait', 'viewer');
      await until(async () => {
        try {
          return (await https(fixture, 'GET', tlsBase() + '/api/auth/status', {})).status === 200;
        } catch {
          return false;
        }
      }, 'the rebuilt guard to serve through nginx');
      const rebuilt = await https(fixture, 'DELETE', tlsBase() + route, { cookie: h.cookie });
      assert.equal(rebuilt.status, 503);
      assert.equal(JSON.parse(rebuilt.text).code, 'ACCOUNT_PURGE_UNAVAILABLE');
      assert.equal(await wsStatus(fixture, nginxPort(), tlsBase(), againSession), 101);
      assert.deepEqual(await snapshot(), saved);

      // Re-running the finished flow is safe: it drains the guard, recreates
      // nginx again and re-verifies both probes before serving.
      const rerun = runScript();
      assert.match(rerun, /drained viewer [0-9a-f]+ wait=0 exit=0/);
      assert.match(rerun, /handback complete/);
      assert.deepEqual(await snapshot(), saved);
      assert.equal(
        JSON.parse((await https(fixture, 'DELETE', tlsBase() + route, { cookie: h.cookie })).text).code,
        'ACCOUNT_PURGE_UNAVAILABLE',
      );

      // Back to the native Viewer: the settled receipt replays with its
      // original result, and bare retries ask for the displayed instance.
      run(
        [root, ...native],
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
      const nativeBase = 'http://' + run([root, ...native], 'port', 'viewer', '8787');
      assert.equal(
        check(await request(nativeBase, route, 'DELETE', undefined, h), 428).code,
        'ACCOUNT_INSTANCE_REQUIRED',
      );
      const replay = check(await request(nativeBase, route, 'DELETE', undefined, confirmed), 200);
      assert.equal(replay.result.deleted.groups, 1);
      assert.equal(replay.result.deleted.messages, 1);
      assert.deepEqual(await snapshot(), saved);

      // A failed precheck never touches the running entry: it keeps serving
      // the native Viewer it was asked to hand back from.
      assert.throws(
        () => runScript({ WG_HANDBACK_BINARY: join(ctx.dir, 'not-a-binary') }),
        /guard binary not executable/,
      );
      assert.equal(
        (
          await https(
            fixture,
            'GET',
            'https://127.0.0.1:' +
              run([root, ...native], 'port', 'nginx', '8443').split(':')[1] +
              '/api/auth/status',
            {},
          )
        ).status,
        200,
      );
      t.diagnostic(
        'in-place flow: drained native Viewer exit=0, guarded HTTPS upstream, both entries 503, private writer isolated by network and address, Secure sessions, WS 101, receipt replay 200, idempotent rerun, failed precheck keeps serving',
      );
    } finally {
      await pg.end();
    }
  },
);

test('a cold-start overlay publishes only the guarded entry', { timeout: 240000 }, async (t) => {
  const ctx = buildFixture(t);
  const { run, root, overlay, yaml, fixture } = ctx;
  const files = [root, overlay, yaml];
  run(
    files,
    'up',
    '-d',
    '--pull',
    'never',
    '--no-build',
    '--wait',
    'postgres',
    'redis',
    'viewer',
    'viewer-rollback',
    'nginx',
  );
  const tlsBase = 'https://127.0.0.1:' + run(files, 'port', 'nginx', '8443').split(':')[1];
  const direct = 'http://' + run(files, 'port', 'viewer', '8787');
  const tlsReply = await https(fixture, 'DELETE', tlsBase + '/api/admin/accounts/cold', {});
  assert.equal(tlsReply.status, 503);
  assert.equal(JSON.parse(tlsReply.text).code, 'ACCOUNT_PURGE_UNAVAILABLE');
  assert.equal(
    check(await request(direct, '/api/admin/accounts/cold', 'DELETE'), 503).code,
    'ACCOUNT_PURGE_UNAVAILABLE',
  );
  const registered = await https(
    fixture,
    'POST',
    tlsBase + '/api/auth/register',
    { 'content-type': 'application/json' },
    JSON.stringify({ username: 'colduser', password: password() }),
  );
  assert.equal(registered.status, 201);
  assert.ok(secureSession(registered.cookies), 'HTTPS session cookie must carry Secure');
  const rollbackId = run(files, 'ps', '-q', 'viewer-rollback');
  assert.deepEqual(
    JSON.parse(
      execFileSync('docker', ['inspect', '-f', '{{json .NetworkSettings.Ports}}', rollbackId], {
        encoding: 'utf8',
      }),
    ),
    {},
  );
  t.diagnostic('cold start: HTTPS and published Viewer 503 with Secure sessions; private writer unpublished');
});

interface ComposeFixture {
  project: string;
  profiles: string;
  cert: string;
  fixture: Fixture;
  native: string[];
  yaml: string;
  root: string;
  overlay: string;
  dir: string;
  config: string;
  run: (files: string[], ...args: string[]) => string;
}
interface HandbackResult {
  code: number | null;
  text: string;
}
interface HandbackJob {
  done: Promise<HandbackResult>;
  text: () => string;
}
function handback(ctx: ComposeFixture, extraFiles: string[] = []): HandbackJob {
  const proc = spawn('sh', [join(dirname(ctx.root), 'docker/handback.sh')], {
    cwd: dirname(ctx.root),
    env: {
      ...ctx.fixture.env,
      COMPOSE_PROJECT_NAME: ctx.project,
      COMPOSE_FILE: [ctx.root, ctx.overlay, ctx.yaml, ...extraFiles].join(':'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let text = '';
  proc.stdout.on('data', (s) => {
    text += s;
  });
  proc.stderr.on('data', (s) => {
    text += s;
  });
  const done = (async () => {
    const [code]: unknown[] = await once(proc, 'exit');
    assert.ok(code === null || typeof code === 'number');
    return { code, text };
  })();
  return { done, text: () => text };
}

const inspect = (id: string) => JSON.parse(execFileSync('docker', ['inspect', id], { encoding: 'utf8' }))[0];
const closed = async (address: string) => {
  // Docker's host proxy can still accept TCP while the application drains.
  // A real HTTP exchange distinguishes that from admission by the Viewer.
  const u = new URL(address + '/api/auth/status');
  const options = { method: 'GET', rejectUnauthorized: false, timeout: 1000 };
  const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, options);
  req.on('timeout', () => req.destroy(new Error('admission check timed out')));
  const reply = once(req, 'response');
  req.end();
  try {
    await reply;
    return false;
  } catch {
    return true;
  } finally {
    req.destroy();
  }
};
const noLegacy = (ctx: ComposeFixture) => {
  const ids = ctx.run([ctx.root, ctx.overlay, ctx.yaml], 'ps', '--all', '-q', 'viewer-rollback');
  if (ids) assert.equal(inspect(ids).State.Running, false, 'private writer must not be active');
};
async function register(ctx: ComposeFixture, username = 'owner') {
  const base = 'http://' + ctx.run([ctx.root, ...ctx.native], 'port', 'viewer', '8787');
  const res = await request(base, '/api/auth/register', 'POST', { username, password: password() });
  check(res, 201);
  return { base, h: { cookie: cookie(res) } };
}
function record(t: TestContext, label: string, result: { code: number | null; text: string }) {
  assert.ok(
    !result.text.includes('postgres://') && !result.text.includes('postgresql://'),
    'no DSN in handback logs',
  );
  t.diagnostic(label + ': exit=' + result.code + '\n' + result.text);
}

test(
  'both published entries drain PG-blocked writes beyond ten seconds with complete replies',
  { timeout: 180000 },
  async (t) => {
    const ctx = buildFixture(t),
      native = [ctx.root, ...ctx.native];
    ctx.run(
      native,
      'up',
      '-d',
      '--pull',
      'never',
      '--no-build',
      '--wait',
      'postgres',
      'redis',
      'viewer',
      'nginx',
    );
    const pg = new Pool({
      connectionString:
        'postgres://postgres:postgres@' + ctx.run(native, 'port', 'postgres', '5432') + '/weibogroup',
    });
    const lock = await pg.connect();
    let job: HandbackJob | undefined;
    try {
      const { base, h } = await register(ctx);
      const tlsBase = 'https://' + ctx.run(native, 'port', 'nginx', '8443');
      const viewerId = ctx.run(native, 'ps', '-q', 'viewer'),
        nginxId = ctx.run(native, 'ps', '-q', 'nginx');
      await lock.query('begin');
      await lock.query('lock table accounts in access exclusive mode');
      const direct = fetch(base + '/api/admin/accounts', {
        method: 'POST',
        headers: { ...h, 'content-type': 'application/json' },
        body: JSON.stringify({ accountId: 'direct-drain', profileDir: join(ctx.profiles, 'direct-drain') }),
        signal: AbortSignal.timeout(60000),
      })
        .then(async (res) => {
          const data: unknown = await res.json();
          return { status: res.status, data };
        })
        .catch((error: unknown) => ({ status: 0, data: String(error) }));
      const tls = https(
        ctx.fixture,
        'POST',
        tlsBase + '/api/admin/accounts',
        { ...h, 'content-type': 'application/json' },
        JSON.stringify({ accountId: 'https-drain', profileDir: join(ctx.profiles, 'https-drain') }),
      ).catch((error: unknown) => ({ status: 0, text: String(error) }));
      await until(
        async () =>
          Number(
            (
              await pg.query(
                "select count(*) n from pg_locks l join pg_stat_activity a using(pid) where datname=current_database() and relation='accounts'::regclass and not granted",
              )
            ).rows[0].n,
          ) === 2,
        'both real writes entered PG',
      );
      job = handback(ctx);
      await until(() => job!.text().includes('draining:'), 'initial preflight finished');
      await until(
        async () => (await closed(base)) && (await closed(tlsBase)),
        'both listeners stop admission',
      );
      await delay(11500);
      assert.equal(inspect(viewerId).State.Running, true);
      assert.equal(inspect(nginxId).State.Running, true);
      noLegacy(ctx);
      await lock.query('rollback');
      const directResult = await direct;
      assert.equal(directResult.status, 200, JSON.stringify(directResult.data));
      assert.equal((await tls).status, 200);
      const result = await job.done;
      record(t, 'two accepted writes after 11.5s', result);
      assert.equal(result.code, 0, result.text);
      assert.match(result.text, /drained nginx .* wait=0 exit=0/);
      assert.match(result.text, /drained viewer .* wait=0 exit=0/);
      const counts = (
        await pg.query(
          'select account_id,count(*)::int n from accounts group by account_id order by account_id',
        )
      ).rows;
      assert.deepEqual(counts, [
        { account_id: 'direct-drain', n: 1 },
        { account_id: 'https-drain', n: 1 },
      ]);
      const oldBase = 'https://' + ctx.run([ctx.root, ctx.overlay, ctx.yaml], 'port', 'nginx', '8443');
      const readback = await https(ctx.fixture, 'GET', oldBase + '/api/admin/accounts', h);
      assert.equal(readback.status, 200);
      const payload: unknown = JSON.parse(readback.text);
      assert.ok(
        payload && typeof payload === 'object' && 'accounts' in payload && Array.isArray(payload.accounts),
      );
      const ids = payload.accounts.map((account: unknown) => {
        assert.ok(
          account &&
            typeof account === 'object' &&
            'accountId' in account &&
            typeof account.accountId === 'string',
        );
        return account.accountId;
      });
      assert.deepEqual(ids.sort(), ['direct-drain', 'https-drain']);
    } finally {
      await lock.query('rollback').catch(() => {});
      lock.release();
      if (job) await job.done;
      await pg.end();
    }
  },
);

test(
  'the final check catches a newly registered purge in the effective business database and schema',
  { timeout: 240000 },
  async (t) => {
    const ctx = buildFixture(t),
      native = [ctx.root, ...ctx.native];
    ctx.run(native, 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'postgres', 'redis');
    const host = ctx.run(native, 'port', 'postgres', '5432');
    const admin = new Pool({ connectionString: 'postgres://postgres:postgres@' + host + '/weibogroup' });
    await admin.query('create database business');
    await admin.query('create table viewer_account_purges(settled boolean)');
    const business = new Pool({ connectionString: 'postgres://postgres:postgres@' + host + '/business' });
    await business.query('create schema tenant');
    const businessDSN =
      'postgres://postgres:postgres@postgres:5432/business?options=-c%20search_path%3Dtenant%2Cpublic';
    const envFile = join(ctx.dir, 'business.yaml');
    writeFileSync(
      envFile,
      `services:\n  viewer:\n    environment:\n      WEIBO_CHAT_DB_URL: ${JSON.stringify(businessDSN)}\n  viewer-rollback:\n    environment:\n      WEIBO_CHAT_DB_URL: ${JSON.stringify(businessDSN)}\n`,
    );
    native.push(envFile);
    const pg = new Pool({
      connectionString:
        'postgres://postgres:postgres@' + host + '/business?options=-c%20search_path%3Dtenant%2Cpublic',
    });
    const lock = await pg.connect(),
      gate = await pg.connect();
    let job: HandbackJob | undefined;
    try {
      ctx.run(native, 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'viewer', 'nginx');
      await business.query(
        'create table public.accounts(account_id text); create table public.viewer_account_instances(instance_id uuid); create table public.viewer_account_purges(settled boolean)',
      );
      const { base, h } = await register(ctx);
      const id = 'late-purge',
        path = join(ctx.profiles, id),
        route = '/api/admin/accounts/' + id;
      check(await request(base, '/api/admin/accounts', 'POST', { accountId: id, profileDir: path }, h), 200);
      mkdirSync(path);
      writeFileSync(join(path, 'original'), 'preserve the actual staged bytes');
      check(await request(base, route + '/archive', 'POST', undefined, h), 200);
      const confirmed = await displayedPurge(base, id, h);
      await pg.query(`create function fail_purge() returns trigger language plpgsql as $$begin perform pg_advisory_xact_lock(4192387); raise exception 'isolated rollback'; end$$;
      create trigger fail_purge before delete on accounts for each row execute function fail_purge()`);
      await gate.query('select pg_advisory_lock(4192387)');
      await lock.query('begin');
      await lock.query('lock table viewer_account_instances in access exclusive mode');
      const reply = fetch(base + route, {
        method: 'DELETE',
        headers: confirmed,
        signal: AbortSignal.timeout(60000),
      })
        .then(async (res) => {
          const data: unknown = await res.json();
          return { status: res.status, data };
        })
        .catch((error: unknown) => ({ status: 0, data: String(error) }));
      await until(
        async () =>
          (
            await pg.query(
              "select exists(select 1 from pg_locks where relation='viewer_account_instances'::regclass and not granted) waiting",
            )
          ).rows[0].waiting,
        'DELETE accepted before its intent exists',
      );
      const viewerId = ctx.run(native, 'ps', '-q', 'viewer');
      job = handback(ctx, [envFile]);
      await until(() => job!.text().includes('draining:'), 'preflight zero on the effective connection');
      assert.match(job.text(), /preflight: unsettled=0/);
      await until(() => closed(base), 'original writer listener closed');
      await lock.query('rollback');
      await until(
        async () => readdirSync(ctx.profiles).some((n) => n.startsWith(id + '.deleting-')),
        'real purge moved the bytes',
      );
      const staged = readdirSync(ctx.profiles).find((n) => n.startsWith(id + '.deleting-'))!;
      mkdirSync(path);
      writeFileSync(join(path, 'occupied'), 'retain this conflict too');
      await gate.query('select pg_advisory_unlock(4192387)');
      const purgeReply = await reply;
      assert.equal(purgeReply.status, 503, JSON.stringify(purgeReply.data));
      assert.ok(purgeReply.data && typeof purgeReply.data === 'object' && 'code' in purgeReply.data);
      assert.equal(purgeReply.data.code, 'PROFILE_RECOVERY_PENDING');
      const result = await job.done;
      record(t, 'preflight zero, final pending in business/tenant', result);
      assert.notEqual(result.code, 0);
      assert.match(result.text, /final: unsettled=1/);
      assert.ok(!result.text.includes('handback complete'));
      noLegacy(ctx);
      assert.equal(
        (await admin.query('select count(*)::int n from viewer_account_purges where not settled')).rows[0].n,
        0,
      );
      assert.equal(
        (await business.query('select count(*)::int n from viewer_account_purges where not settled')).rows[0]
          .n,
        0,
      );
      assert.equal(
        (await pg.query('select count(*)::int n from viewer_account_purges where not settled')).rows[0].n,
        1,
      );
      assert.equal(
        readFileSync(join(ctx.profiles, staged, 'original'), 'utf8'),
        'preserve the actual staged bytes',
      );
      assert.equal(readFileSync(join(path, 'occupied'), 'utf8'), 'retain this conflict too');

      // Restart exactly the original protected binary while nginx remains shut.
      execFileSync('docker', ['start', viewerId]);
      const recoverBase = 'http://' + ctx.run(native, 'port', 'viewer', '8787');
      await until(async () => {
        try {
          return (await request(recoverBase, '/health/ready')).status === 200;
        } catch {
          return false;
        }
      }, 'native recovery listener');
      const pending = await handback(ctx, [envFile]).done;
      record(t, 'initial check sees actual pending receipt', pending);
      assert.notEqual(pending.code, 0);
      assert.match(pending.text, /preflight: unsettled=1/);
      noLegacy(ctx);
      renameSync(path, path + '.occupied');
      check(await request(recoverBase, route + '/restore', 'POST', undefined, h), 200);
      assert.equal(readFileSync(join(path, 'original'), 'utf8'), 'preserve the actual staged bytes');
      assert.equal(existsSync(join(ctx.profiles, staged)), false);
      assert.equal(
        (await pg.query('select count(*)::int n from viewer_account_purges where not settled')).rows[0].n,
        0,
      );
      await pg.query('drop trigger fail_purge on accounts; drop function fail_purge()');

      // The same server/database with another search_path is not the same target.
      const wrongSchema = join(ctx.dir, 'wrong-schema.yaml');
      writeFileSync(
        wrongSchema,
        'services:\n  viewer-rollback:\n    environment:\n      WEIBO_CHAT_DB_URL: "postgres://postgres:postgres@postgres:5432/business"\n',
      );
      const mismatch = await handback(ctx, [envFile, wrongSchema]).done;
      record(t, 'legacy public schema mismatch', mismatch);
      assert.notEqual(mismatch.code, 0);
      assert.match(mismatch.text, /differs from native/);
      noLegacy(ctx);
      const success = await handback(ctx, [envFile]).done;
      record(t, 'native recovery followed by safe rerun', success);
      assert.equal(success.code, 0, success.text);
      assert.equal(readFileSync(join(path, 'original'), 'utf8'), 'preserve the actual staged bytes');
    } finally {
      await lock.query('rollback').catch(() => {});
      await gate.query('select pg_advisory_unlock_all()').catch(() => {});
      lock.release();
      gate.release();
      if (job) await job.done;
      await Promise.all([pg.end(), business.end(), admin.end()]);
    }
  },
);

test('nonzero native and nginx exits block the private writer', { timeout: 240000 }, async (t) => {
  const ctx = buildFixture(t),
    native = [ctx.root, ...ctx.native];
  const wrapper = join(ctx.dir, 'exit17.cjs'),
    wrapYaml = join(ctx.dir, 'exit17.yaml');
  writeFileSync(
    wrapper,
    `const {spawn}=require('child_process'); const p=spawn('/app/bin/native-viewer',process.argv.slice(2),{stdio:'inherit'}); process.on('SIGTERM',()=>p.kill('SIGTERM')); p.on('exit',()=>process.exit(17));`,
  );
  writeFileSync(
    wrapYaml,
    `services:\n  viewer:\n    command: ["node", "/tmp/exit17.cjs", "-host", "0.0.0.0", "-config", "/app/config/config.yaml", "-handoff-dir", "/tmp/weibogroup-viewer-handoff", "-groups", "identity,account-management,health,static,docs,directory,history,messages,unread"]\n    volumes:\n      - ${JSON.stringify(wrapper + ':/tmp/exit17.cjs:ro')}\n`,
  );
  ctx.run(
    [...native, wrapYaml],
    'up',
    '-d',
    '--pull',
    'never',
    '--no-build',
    '--wait',
    'postgres',
    'redis',
    'viewer',
    'nginx',
  );
  const rejected = await handback(ctx).done;
  record(t, 'native wrapper exits 17', rejected);
  assert.notEqual(rejected.code, 0);
  assert.match(rejected.text, /wait=17 exit=17/);
  noLegacy(ctx);
  ctx.run(
    native,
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
  const pg = new Pool({
    connectionString:
      'postgres://postgres:postgres@' + ctx.run(native, 'port', 'postgres', '5432') + '/weibogroup',
  });
  const lock = await pg.connect();
  let job: HandbackJob | undefined;
  try {
    const { base, h } = await register(ctx);
    const tlsBase = 'https://' + ctx.run(native, 'port', 'nginx', '8443');
    await lock.query('begin');
    await lock.query('lock table accounts in access exclusive mode');
    const reply = https(
      ctx.fixture,
      'POST',
      tlsBase + '/api/admin/accounts',
      { ...h, 'content-type': 'application/json' },
      JSON.stringify({ accountId: 'forced-nginx', profileDir: join(ctx.profiles, 'forced-nginx') }),
    ).catch(() => ({ status: 0 }));
    await until(
      async () =>
        (
          await pg.query(
            "select exists(select 1 from pg_locks where relation='accounts'::regclass and not granted) waiting",
          )
        ).rows[0].waiting,
      'HTTPS request admitted',
    );
    job = handback(ctx);
    await until(() => job!.text().includes('draining:'), 'stop commands launched');
    await until(() => closed(base), 'native admission closed');
    const nginxId = ctx.run(native, 'ps', '-q', 'nginx');
    execFileSync('docker', ['kill', '--signal=KILL', nginxId]);
    await lock.query('rollback');
    await reply;
    const result = await job.done;
    record(t, 'nginx forcibly killed while draining', result);
    assert.notEqual(result.code, 0);
    assert.match(result.text, /drained nginx .* wait=137 exit=137/);
    noLegacy(ctx);
    assert.ok(!result.text.includes('handback complete'));
  } finally {
    await lock.query('rollback').catch(() => {});
    lock.release();
    if (job) await job.done;
    await pg.end();
  }
});

test(
  'both real entry probes reject wrong status, code, maintenance bodies and network errors',
  { timeout: 600000 },
  async (t) => {
    const ctx = buildFixture(t),
      native = [ctx.root, ...ctx.native];
    ctx.run(native, 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'postgres', 'redis');
    // A candidate facade runs the real guard with its local status channel, but
    // corrupts the published probe reply. The private writer must never start.
    const facade = join(ctx.dir, 'facade.cjs');
    writeFileSync(
      facade,
      `const fs=require('fs'),http=require('http'),{spawn,execFileSync}=require('child_process');
    const check=process.argv.slice(2).find(x=>['-check-resources','-check-media-handoff','-retire-media-generation','-redis-binding','-handoff-target'].includes(x));
    if(check){execFileSync('/app/bin/handback-viewer',['-config','/app/config/config.yaml','-docs','/app/dist/viewer-docs',...process.argv.slice(2)],{stdio:'inherit'});process.exit(0)}
    const cfg=JSON.parse(fs.readFileSync('/app/config/config.yaml'));cfg.webPort=8788;fs.writeFileSync('/tmp/facade.json',JSON.stringify(cfg));
    const p=spawn('/app/bin/handback-viewer',['-handback','-host','0.0.0.0','-config','/tmp/facade.json','-handoff-dir','/tmp/weibogroup-viewer-handoff','-legacy-url','http://viewer-rollback:8787'],{stdio:'inherit'});
    const counts={viewer:0,https:0};
    const server=http.createServer((req,res)=>{if(req.method==='DELETE'){const entry=req.headers['x-forwarded-proto']==='https'?'https':'viewer';counts[entry]++;let mode=process.env.PROBE_FAULT;
      if(mode.startsWith('final-'))mode=mode==='final-'+entry&&counts[entry]>1?'case':'good';
      if(mode==='network'){res.destroy();return;}res.writeHead(mode==='status'?200:503,{'content-type':'application/json'});res.end(mode==='code'?'{"code":"MAINTENANCE"}':mode==='case'?'{"Code":"ACCOUNT_PURGE_UNAVAILABLE"}':mode==='number'?'{"code":503}':mode==='html'?'<html>ACCOUNT_PURGE_UNAVAILABLE</html>':'{"code":"ACCOUNT_PURGE_UNAVAILABLE"}');return;}
      const q=http.request({host:'127.0.0.1',port:8788,path:req.url,method:req.method,headers:req.headers},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res);});q.on('error',()=>{res.writeHead(502);res.end();});req.pipe(q);});server.listen(8787,'0.0.0.0');
    process.on('SIGTERM',()=>{server.close();p.kill('SIGTERM');});p.on('exit',code=>process.exit(code));`,
    );
    for (const entry of ['viewer', 'https'] as const)
      for (const fault of ['status', 'code', 'case', 'number', 'html', 'network'] as const) {
        await t.test(entry + ':' + fault, async (st) => {
          ctx.run(
            native,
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
          const faultYaml = join(ctx.dir, 'fault.yaml');
          if (entry === 'viewer') {
            writeFileSync(
              faultYaml,
              `services:\n  viewer:\n    command: ["node", "/tmp/facade.cjs"]\n    environment:\n      PROBE_FAULT: ${fault}\n    volumes:\n      - ${JSON.stringify(facade + ':/tmp/facade.cjs:ro')}\n`,
            );
          } else {
            const nginx = join(ctx.dir, 'fault.conf');
            const response =
              fault === 'status'
                ? `return 200 '{"code":"ACCOUNT_PURGE_UNAVAILABLE"}';`
                : fault === 'code'
                  ? `return 503 '{"code":"MAINTENANCE"}';`
                  : fault === 'case'
                    ? `return 503 '{"Code":"ACCOUNT_PURGE_UNAVAILABLE"}';`
                    : fault === 'number'
                      ? `return 503 '{"code":503}';`
                      : fault === 'html'
                        ? `return 503 '<html>ACCOUNT_PURGE_UNAVAILABLE</html>';`
                        : 'return 444;';
            writeFileSync(
              nginx,
              readFileSync(resolve('nginx/nginx.conf'), 'utf8').replace(
                '    location / {\n        proxy_pass http://viewer;',
                `    location = /api/admin/accounts/handback-probe { ${response} }\n    location / {\n        proxy_pass http://viewer;`,
              ),
            );
            writeFileSync(
              faultYaml,
              `services:\n  nginx:\n    volumes:\n      - ${JSON.stringify(nginx + ':/etc/nginx/conf.d/default.conf:ro')}\n`,
            );
          }
          const result = await handback(ctx, [faultYaml]).done;
          record(st, entry + ' ' + fault, result);
          assert.notEqual(result.code, 0);
          assert.match(result.text, /probe (requires|network failure)/);
          assert.ok(!result.text.includes('handback complete'));
          noLegacy(ctx);
          for (const service of ['viewer', 'nginx']) {
            const id = ctx.run([ctx.root, ctx.overlay, ctx.yaml], 'ps', '--all', '-q', service);
            assert.equal(inspect(id).State.Running, false, service + ' closed after failed probe');
          }
        });
      }
    for (const entry of ['viewer', 'https'] as const)
      await t.test('final:' + entry, async (st) => {
        ctx.run(
          native,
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
        const faultYaml = join(ctx.dir, 'final-fault.yaml');
        writeFileSync(
          faultYaml,
          `services:\n  viewer:\n    command: ["node", "/tmp/facade.cjs"]\n    environment:\n      PROBE_FAULT: final-${entry}\n    volumes:\n      - ${JSON.stringify(facade + ':/tmp/facade.cjs:ro')}\n`,
        );
        const result = await handback(ctx, [faultYaml]).done;
        record(st, 'final acceptance failure at ' + entry, result);
        assert.notEqual(result.code, 0);
        assert.match(result.text, /HTTPS entry: HTTP 503 ACCOUNT_PURGE_UNAVAILABLE/);
        assert.match(result.text, /final (published Viewer|HTTPS entry): guard probe requires/);
        assert.ok(!result.text.includes('handback complete'));
        for (const service of ['viewer', 'nginx', 'viewer-rollback']) {
          const id = ctx.run([ctx.root, ctx.overlay, ctx.yaml], 'ps', '--all', '-q', service);
          assert.ok(id, service + ' was created');
          assert.equal(inspect(id).State.Running, false, service + ' closed after final failure');
        }
      });
  },
);

test(
  'image defaults and Compose launch overrides are checked before admission closes',
  { timeout: 480000 },
  async (t) => {
    const ctx = buildFixture(t),
      native = [ctx.root, ...ctx.native];
    const badImage = ctx.project + '-entry:bad';
    const dockerfile = join(ctx.dir, 'Dockerfile');
    writeFileSync(dockerfile, `FROM ${ctx.fixture.image}\nENTRYPOINT ["sh","-c","exit 77"]\n`);
    execFileSync('docker', ['build', '--pull=false', '--network=none', '-q', '-t', badImage, ctx.dir], {
      stdio: 'pipe',
    });
    t.after(() => execFileSync('docker', ['image', 'rm', badImage], { stdio: 'pipe' }));
    ctx.run(
      native,
      'up',
      '-d',
      '--pull',
      'never',
      '--no-build',
      '--wait',
      'postgres',
      'redis',
      'viewer',
      'nginx',
    );
    const tlsBase = () => 'https://' + ctx.run(native, 'port', 'nginx', '8443');
    const registered = await https(
      ctx.fixture,
      'POST',
      tlsBase() + '/api/auth/register',
      { 'content-type': 'application/json' },
      JSON.stringify({ username: 'owner', password: password() }),
    );
    assert.equal(registered.status, 201);
    assert.ok(secureSession(registered.cookies));
    const h = { cookie: registered.cookies[0].split(';')[0] };
    assert.equal(
      (
        await https(
          ctx.fixture,
          'POST',
          tlsBase() + '/api/admin/accounts',
          { ...h, 'content-type': 'application/json' },
          JSON.stringify({ accountId: 'preserved', profileDir: join(ctx.profiles, 'preserved') }),
        )
      ).status,
      200,
    );
    const originalViewer = ctx.run(native, 'ps', '-q', 'viewer'),
      originalNginx = ctx.run(native, 'ps', '-q', 'nginx');
    const originalPID = inspect(originalViewer).State.Pid;
    const override = join(ctx.dir, 'launch.yaml');
    for (const [label, image, options] of [
      ['inherited custom image entrypoint', badImage, ''],
      ['null inherits custom image entrypoint', badImage, '    entrypoint: null\n'],
      ['custom Compose entrypoint', ctx.fixture.image, '    entrypoint: ["sh", "-c", "exit 77"]\n'],
    ])
      await t.test(label, async (st) => {
        ctx.fixture.env.WG_ROLLBACK_VIEWER_IMAGE = image;
        writeFileSync(override, `services:\n  viewer-rollback:\n${options || '    restart: "no"\n'}`);
        const result = await handback(ctx, [override]).done;
        record(st, label, result);
        assert.notEqual(result.code, 0);
        assert.ok(!result.text.includes('draining:') && !result.text.includes('handback complete'));
        assert.equal(ctx.run(native, 'ps', '-q', 'viewer'), originalViewer);
        assert.equal(ctx.run(native, 'ps', '-q', 'nginx'), originalNginx);
        assert.equal(inspect(originalViewer).State.Pid, originalPID);
        assert.equal((await https(ctx.fixture, 'GET', tlsBase() + '/api/auth/me', h)).status, 200);
        assert.equal(
          JSON.parse((await https(ctx.fixture, 'GET', tlsBase() + '/api/admin/accounts', h)).text).accounts
            .length,
          1,
        );
        noLegacy(ctx);
      });
    for (const [label, image, options] of [
      ['inherited standard image command', ctx.fixture.image, '    command: null\n'],
      ['empty command list', ctx.fixture.image, '    command: []\n'],
      ['empty command string', ctx.fixture.image, '    command: ""\n'],
      [
        'cleared entrypoint and inherited image command',
        ctx.fixture.image,
        '    entrypoint: []\n    command: null\n',
      ],
      ['empty entrypoint list overrides custom image', badImage, '    entrypoint: []\n'],
      ['empty entrypoint string overrides custom image', badImage, '    entrypoint: ""\n'],
      [
        'explicit node entrypoint and command',
        badImage,
        '    entrypoint: ["node"]\n    command: ["dist/app/viewer.js"]\n',
      ],
      [
        'entrypoint supplies the entire command',
        badImage,
        '    entrypoint: ["node", "dist/app/viewer.js"]\n    command: []\n',
      ],
    ])
      await t.test(label, async (st) => {
        ctx.fixture.env.WG_ROLLBACK_VIEWER_IMAGE = image;
        writeFileSync(override, `services:\n  viewer-rollback:\n${options}`);
        const result = await handback(ctx, [override]).done;
        record(st, label, result);
        assert.equal(result.code, 0, result.text);
        const old = inspect(ctx.run([ctx.root, ctx.overlay, ctx.yaml], 'ps', '-q', 'viewer-rollback'));
        assert.equal(
          old.Image,
          execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], {
            encoding: 'utf8',
          }).trim(),
        );
        assert.ok(
          old.Config.Env.includes('WG_HANDOFF_LITERAL=before$after'),
          'snapshot preserves literal dollar values',
        );
        st.diagnostic(
          'actual released image=' + old.Image + ' path=' + old.Path + ' args=' + JSON.stringify(old.Args),
        );
        const port = 'https://' + ctx.run([ctx.root, ctx.overlay, ctx.yaml], 'port', 'nginx', '8443');
        assert.equal((await https(ctx.fixture, 'GET', port + '/api/auth/me', h)).status, 200);
        for (const base of [
          port,
          'http://' + ctx.run([ctx.root, ctx.overlay, ctx.yaml], 'port', 'viewer', '8787'),
        ]) {
          const reply = base.startsWith('https:')
            ? await https(ctx.fixture, 'DELETE', base + '/api/admin/accounts/preserved', h)
            : await request(base, '/api/admin/accounts/preserved', 'DELETE', undefined, h);
          assert.equal(reply.status, 503);
        }
        ctx.run([ctx.root, ctx.overlay, ctx.yaml], 'stop', '--timeout', '-1', 'viewer-rollback');
        ctx.run(
          native,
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
      });
  },
);

test(
  'a tag change during drain cannot replace the image selected by preflight',
  { timeout: 180000 },
  async (t) => {
    const ctx = buildFixture(t),
      native = [ctx.root, ...ctx.native];
    const tag = ctx.project + '-pinned:rollback',
      replacement = ctx.project + '-pinned:replacement';
    execFileSync('docker', ['tag', ctx.fixture.image, tag]);
    writeFileSync(
      join(ctx.dir, 'Dockerfile'),
      `FROM ${ctx.fixture.image}\nENTRYPOINT ["sh","-c","exit 77"]\n`,
    );
    execFileSync('docker', ['build', '--pull=false', '--network=none', '-q', '-t', replacement, ctx.dir], {
      stdio: 'pipe',
    });
    t.after(() => execFileSync('docker', ['image', 'rm', tag, replacement], { stdio: 'pipe' }));
    const originalImage = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', tag], {
      encoding: 'utf8',
    }).trim();
    ctx.fixture.env.WG_ROLLBACK_VIEWER_IMAGE = tag;
    ctx.run(
      native,
      'up',
      '-d',
      '--pull',
      'never',
      '--no-build',
      '--wait',
      'postgres',
      'redis',
      'viewer',
      'nginx',
    );
    const pg = new Pool({
      connectionString:
        'postgres://postgres:postgres@' + ctx.run(native, 'port', 'postgres', '5432') + '/weibogroup',
    });
    const lock = await pg.connect();
    let job: HandbackJob | undefined;
    try {
      const { base, h } = await register(ctx);
      await lock.query('begin');
      await lock.query('lock table accounts in access exclusive mode');
      const reply = fetch(base + '/api/admin/accounts', {
        method: 'POST',
        headers: { ...h, 'content-type': 'application/json' },
        body: JSON.stringify({ accountId: 'pinned', profileDir: join(ctx.profiles, 'pinned') }),
        signal: AbortSignal.timeout(60000),
      });
      await until(
        async () =>
          (
            await pg.query(
              "select exists(select 1 from pg_locks where relation='accounts'::regclass and not granted) waiting",
            )
          ).rows[0].waiting,
        'write entered PG',
      );
      job = handback(ctx);
      await until(() => job!.text().includes('draining:'), 'image selection completed');
      execFileSync('docker', ['tag', replacement, tag]);
      await lock.query('rollback');
      const response = await reply;
      assert.equal(response.status, 200);
      await response.arrayBuffer();
      const result = await job.done;
      record(t, 'tag changed after preflight', result);
      assert.equal(result.code, 0, result.text);
      const old = inspect(ctx.run([ctx.root, ctx.overlay, ctx.yaml], 'ps', '-q', 'viewer-rollback'));
      assert.equal(old.Image, originalImage);
      assert.equal(
        (await pg.query("select count(*)::int n from accounts where account_id='pinned'")).rows[0].n,
        1,
      );
      t.diagnostic(
        'actual released image stayed ' + old.Image + ' process=' + old.Path + ' ' + old.Args.join(' '),
      );
    } finally {
      await lock.query('rollback').catch(() => {});
      lock.release();
      if (job) await job.done;
      await pg.end();
    }
  },
);

test(
  'a clean checkout builds and prepares the shipped native entry, then hands back and recovers',
  { timeout: 600000 },
  async (t) => {
    const checkout = sandbox(t, 'pr3b-native-clean-');
    execFileSync('git', ['clone', '--quiet', '--shared', resolve('.'), checkout], { stdio: 'pipe' });
    // No dependencies, generated assets or uncommitted files are copied.
    assert.equal(existsSync(join(checkout, 'node_modules')), false);
    assert.equal(existsSync(join(checkout, 'dist/bin/weibogroup-viewer')), false);
    assert.equal(existsSync(join(checkout, 'public/admin.html')), false);
    const evidence = process.env.WEIBO_HANDOFF_EVIDENCE_DIR || checkout;
    const buildOptions = {
      cwd: checkout,
      env: { ...process.env, CGO_ENABLED: '0' },
      timeout: 180000,
      maxBuffer: 16 * 1024 * 1024,
    };
    writeFileSync(
      join(evidence, 'clean-npm-ci.log'),
      execFileSync('npm', ['ci', '--prefer-offline'], buildOptions),
    );
    writeFileSync(
      join(evidence, 'clean-build.log'),
      execFileSync('npm', ['run', 'build:viewer:go'], buildOptions),
    );
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim();
    t.diagnostic('clean source revision=' + revision + '; npm ci and static build:viewer:go completed');
    for (const port of ['', '8443'])
      await t.test(port ? 'fixed HTTPS 8443' : 'dynamic published HTTPS and missing protocol', async (st) => {
        const label = port ? 'fixed' : 'dynamic';
        const ctx = buildFixture(st, checkout, join(checkout, 'dist/bin/weibogroup-viewer'), true, port);
        const native = [ctx.root, ...ctx.native],
          guarded = [ctx.root, ctx.overlay, ctx.yaml];
        ctx.run(native, 'config', '--quiet');
        ctx.run(native, 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'postgres', 'redis');
        ctx.run(
          native,
          'run',
          '--rm',
          '--no-deps',
          '--user',
          '0:0',
          '--entrypoint',
          'sh',
          'viewer',
          '-c',
          'chown "$1:$2" /app/profiles /app/data /app/logs',
          'sh',
          String(process.getuid!()),
          String(process.getgid!()),
        );
        ctx.run(
          native,
          'run',
          '--rm',
          '--no-deps',
          '--entrypoint',
          'sh',
          'viewer',
          '-c',
          'test -x /app/bin/native-viewer && test -r /app/public/admin.html && test -r /app/dist/viewer-docs/requests.json && test -r /app/config/config.yaml && test -w /app/profiles && test -w /app/data && test -w /app/logs',
        );
        ctx.run(native, 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'viewer', 'nginx');
        const viewerId = ctx.run(native, 'ps', '-q', 'viewer'),
          nginxId = ctx.run(native, 'ps', '-q', 'nginx');
        const state = JSON.parse(
          execFileSync(
            'docker',
            [
              'exec',
              viewerId,
              '/app/bin/native-viewer',
              '-handoff-status',
              '-handoff-dir',
              '/tmp/weibogroup-viewer-handoff',
            ],
            { encoding: 'utf8' },
          ),
        );
        assert.equal(state.mode, 'native');
        assert.equal(state.phase, 'serving');
        const before = inspect(viewerId);
        assert.equal(before.Path, '/app/bin/native-viewer');
        assert.equal(before.Config.User, '1000:1000');
        assert.ok(before.Config.Env.includes('AI_ANALYSIS_SOCKET=/app/run/analysis/service.sock'));
        assert.equal(
          execFileSync('docker', ['exec', viewerId, 'stat', '-c', '%a', '/tmp/weibogroup-viewer-handoff'], {
            encoding: 'utf8',
          }).trim(),
          '700',
        );
        const processes = execFileSync('docker', ['top', viewerId, '-eo', 'pid,comm,args'], {
          encoding: 'utf8',
        });
        assert.match(processes, /\/app\/bin\/native-viewer/);
        assert.doesNotMatch(processes, /node dist\/app\/viewer\.js/);
        st.diagnostic(
          'native image=' +
            before.Image +
            ' user=' +
            before.Config.User +
            ' AI_ANALYSIS_SOCKET configured=true\n' +
            processes,
        );
        let tlsBase = 'https://' + ctx.run(native, 'port', 'nginx', '8443');
        if (port) assert.equal(new URL(tlsBase).port, port);
        else assert.notEqual(new URL(tlsBase).port, '8443');
        const anonymousAdmin = await https(ctx.fixture, 'GET', tlsBase + '/admin.html', {});
        assert.equal(anonymousAdmin.status, 302);
        assert.equal(anonymousAdmin.headers.location, '/login?callback=%2Fadmin.html');
        const html = await https(ctx.fixture, 'GET', tlsBase + '/login', {});
        assert.equal(html.status, 200);
        const asset = html.text.match(/src="(\/assets\/[^\"]+\.js)"/);
        assert.ok(asset);
        assert.equal((await https(ctx.fixture, 'GET', tlsBase + asset[1], {})).status, 200);
        const docs = await https(ctx.fixture, 'GET', tlsBase + '/api/docs/json', {});
        assert.equal(docs.status, 200);
        assert.match(JSON.parse(docs.text).openapi, /^3\./);
        const browser = await chromium.launch();
        try {
          const context = await browser.newContext({ ignoreHTTPSErrors: true });
          const page = await context.newPage();
          await page.route('**/*', (route) =>
            new URL(route.request().url()).origin === tlsBase ? route.continue() : route.abort(),
          );
          await page.goto(tlsBase + '/admin.html');
          const pass = password();
          await page.locator('input[name="username"]').fill('cleanowner');
          await page.locator('input[name="password"]').fill(pass);
          await page.locator('input[name="confirmPassword"]').fill(pass);
          const registration = page.waitForResponse(
            (res) =>
              new URL(res.url()).pathname === '/api/auth/register' && res.request().method() === 'POST',
          );
          await page.locator('form button[type="submit"]').click();
          assert.equal((await registration).status(), 201);
          await page.waitForURL(tlsBase + '/admin.html');
          await page.locator('.auth-session-badge').waitFor();
          await page.screenshot({ path: join(evidence, 'native-admin-' + label + '.png') });
          const session = (await context.cookies(tlsBase)).find((value) => value.name === 'wg_session');
          assert.ok(session?.secure);
          const h = { cookie: session.name + '=' + session.value };
          assert.equal(await page.evaluate(async () => (await fetch('/api/auth/me')).status), 200);
          assert.equal((await https(ctx.fixture, 'GET', tlsBase + '/admin.html', h)).status, 200);
          const route = '/api/admin/accounts/clean';
          assert.equal(
            (
              await https(
                ctx.fixture,
                'POST',
                tlsBase + '/api/admin/accounts',
                { ...h, 'content-type': 'application/json' },
                JSON.stringify({ accountId: 'clean', profileDir: '/app/profiles/clean' }),
              )
            ).status,
            200,
          );
          execFileSync('docker', [
            'exec',
            viewerId,
            'sh',
            '-c',
            'mkdir /app/profiles/clean && printf original > /app/profiles/clean/bytes',
          ]);
          if (!port) {
            // Remove just the repair mount: retain every base environment value,
            // UID and other mount, exposing the frozen image's root-only protocol.
            const model = JSON.parse(ctx.run(guarded, 'config', '--format', 'json'));
            const volumes = model.services['viewer-rollback'].volumes.filter(
              (mount: { target: string }) => mount.target !== '/app/rpc/analysis.proto',
            );
            const unfixed = join(ctx.dir, 'unfixed.yaml');
            writeFileSync(
              unfixed,
              `services:\n  viewer-rollback:\n    volumes: !override ${JSON.stringify(volumes)}\n`,
            );
            const inaccessible = JSON.parse(
              ctx.run(
                [...guarded, unfixed],
                'run',
                '--rm',
                '--no-deps',
                '-T',
                '--entrypoint',
                'node',
                'viewer-rollback',
                '-e',
                protocolFacts,
              ),
            );
            assert.deepEqual(inaccessible, { uid: 1000, analysis: true, error: 'EACCES' });
            st.diagnostic('unfixed resource read=' + JSON.stringify(inaccessible));
            const rejected = await handback(ctx, [unfixed]).done;
            record(st, 'unfixed protocol preflight', rejected);
            assert.notEqual(rejected.code, 0);
            assert.match(rejected.text, /resources or database target cannot be verified/);
            assert.ok(!rejected.text.includes('draining:'));
            assert.equal(ctx.run(native, 'ps', '-q', 'viewer'), viewerId);
            assert.equal(ctx.run(native, 'ps', '-q', 'nginx'), nginxId);
            assert.equal(inspect(viewerId).State.Pid, before.State.Pid);
            assert.equal(await page.evaluate(async () => (await fetch('/api/auth/me')).status), 200);
            assert.equal(
              JSON.parse((await https(ctx.fixture, 'GET', tlsBase + '/api/admin/accounts', h)).text)
                .accounts[0].accountId,
              'clean',
            );
            assert.equal(
              execFileSync('docker', ['exec', viewerId, 'cat', '/app/profiles/clean/bytes'], {
                encoding: 'utf8',
              }),
              'original',
            );
            noLegacy(ctx);
          }
          // No fixture-provided schema mount: these faults alter only the file
          // consumed by the shipped native/handback overlays, under the real UID.
          if (!port) {
            const schema = join(checkout, 'dist/viewer-docs/requests.json'),
              saved = readFileSync(schema);
            for (const fault of ['missing', 'unreadable', 'invalid', 'mismatch']) {
              if (fault === 'missing') renameSync(schema, schema + '.saved');
              else if (fault === 'unreadable') chmodSync(schema, 0);
              else writeFileSync(schema, fault === 'invalid' ? '{' : '{"POST /fake":{}}');
              try {
                const rejected = await handback(ctx).done;
                record(st, 'schema preflight ' + fault, rejected);
                assert.notEqual(rejected.code, 0);
                assert.doesNotMatch(rejected.text, /draining:/);
                assert.equal(inspect(viewerId).State.Running, true);
                assert.equal(inspect(nginxId).State.Running, true);
                assert.equal((await https(ctx.fixture, 'GET', tlsBase + '/api/auth/me', h)).status, 200);
                assert.equal(
                  (
                    await https(
                      ctx.fixture,
                      'PATCH',
                      tlsBase + route,
                      { ...h, 'content-type': 'application/json' },
                      JSON.stringify({ label: 'schema-' + fault }),
                    )
                  ).status,
                  200,
                );
                noLegacy(ctx);
              } finally {
                if (fault === 'missing') renameSync(schema + '.saved', schema);
                else {
                  chmodSync(schema, 0o644);
                  writeFileSync(schema, saved);
                }
              }
            }
          }
          const result = await handback(ctx).done;
          record(st, 'clean preparation handback', result);
          assert.equal(result.code, 0, result.text);
          assert.match(result.text, /guard resources: uid=1000 schema_sha256=[a-f0-9]{64}/);
          assert.match(
            result.text,
            new RegExp(
              'released resources: uid=1000 analysis=true protocol_sha256=' + analysisProtocolSHA256,
            ),
          );
          for (const service of ['viewer', 'nginx', 'viewer-rollback']) {
            const id = ctx.run(guarded, 'ps', '-q', service),
              object = inspect(id);
            st.diagnostic(
              'guarded ' +
                service +
                ' image=' +
                object.Image +
                ' process=' +
                object.Path +
                ' ' +
                object.Args.join(' '),
            );
          }
          const oldId = ctx.run(guarded, 'ps', '-q', 'viewer-rollback');
          const facts = JSON.parse(
            execFileSync('docker', ['exec', oldId, 'node', '-e', protocolFacts], { encoding: 'utf8' }),
          );
          assert.equal(facts.uid, 1000);
          assert.equal(facts.analysis, true);
          assert.equal(facts.sha256, analysisProtocolSHA256);
          assert.equal(facts.method, '/weibogroup.analysis.Analysis/Submit');
          assert.equal(facts.writable, false);
          assert.equal(inspect(oldId).State.Health.Status, 'healthy');
          st.diagnostic('running legacy protocol=' + JSON.stringify(facts) + ' readiness=healthy');
          tlsBase = 'https://' + ctx.run(guarded, 'port', 'nginx', '8443');
          if (port) assert.equal(new URL(tlsBase).port, port);
          else assert.notEqual(new URL(tlsBase).port, '8443');
          await page.goto(tlsBase + '/admin.html');
          await page.locator('.auth-session-badge').waitFor();
          assert.equal(await page.evaluate(async () => (await fetch('/api/auth/me')).status), 200);
          assert.equal(
            (await context.cookies(tlsBase)).find((value) => value.name === session.name)?.value,
            session.value,
          );
          assert.equal(
            JSON.parse((await https(ctx.fixture, 'GET', tlsBase + '/api/admin/accounts', h)).text).accounts[0]
              .accountId,
            'clean',
          );
          assert.equal((await https(ctx.fixture, 'DELETE', tlsBase + route, h)).status, 503);
          const sameOrigin = await browserHandshake(page);
          assert.deepEqual(sameOrigin, { status: 101, origin: tlsBase, opened: true });
          st.diagnostic(
            label + ' browser original session: /api/auth/me=200 handshake=' + JSON.stringify(sameOrigin),
          );
          await page.screenshot({ path: join(evidence, 'guard-admin-' + label + '.png') });
          const foreign = createHttpsServer(
            { key: readFileSync(join(dirname(ctx.cert), 'server.key')), cert: readFileSync(ctx.cert) },
            (_req, res) => res.end('<!doctype html><title>Other origin</title>'),
          );
          foreign.listen(0, '127.0.0.1');
          await once(foreign, 'listening');
          const address = foreign.address();
          assert.ok(address && typeof address === 'object');
          const foreignPage = await context.newPage();
          try {
            await foreignPage.goto('https://127.0.0.1:' + address.port);
            const differentOrigin = await browserHandshake(foreignPage, tlsBase);
            assert.equal(differentOrigin.status, 403);
            assert.equal(differentOrigin.opened, false);
            assert.notEqual(differentOrigin.origin, tlsBase);
            st.diagnostic(label + ' browser different-origin handshake=' + JSON.stringify(differentOrigin));
          } finally {
            await foreignPage.close();
            const closed = once(foreign, 'close');
            foreign.closeAllConnections();
            foreign.close();
            await closed;
          }
          const liveSocket = await page.evaluateHandle(() => {
            const result = Promise.withResolvers<WebSocket>();
            const url = new URL('/ws', location.href);
            url.protocol = 'wss:';
            const socket = new WebSocket(url);
            socket.onopen = () => result.resolve(socket);
            socket.onerror = () => result.reject(new Error('recovery WebSocket failed'));
            return result.promise;
          });
          const ids = ['nginx', 'viewer', 'viewer-rollback'].map((service) =>
            ctx.run(guarded, 'ps', '-q', service),
          );
          // Docker stops these IDs concurrently. Compose waits for nginx before
          // signalling its upstreams, leaving live browser sockets open indefinitely.
          // Only the test client has a deadline; container drain remains unlimited.
          execFileSync('docker', ['stop', '--timeout', '-1', ...ids], { timeout: 30000 });
          for (const id of ids) {
            const state = inspect(id).State;
            assert.equal(state.ExitCode, 0);
            assert.equal(state.Running, false);
            assert.equal(state.OOMKilled, false);
          }
          await page.waitForFunction((socket) => socket.readyState === WebSocket.CLOSED, liveSocket);
          await liveSocket.dispose();
          st.diagnostic(
            'parallel recovery: nginx, guard and private writer exited 0; live browser WebSocket closed',
          );
          ctx.run(
            native,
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
          const restoredId = ctx.run(native, 'ps', '-q', 'viewer');
          assert.equal(inspect(restoredId).Path, '/app/bin/native-viewer');
          tlsBase = 'https://' + ctx.run(native, 'port', 'nginx', '8443');
          await page.goto(tlsBase + '/admin.html');
          assert.equal(await page.evaluate(async () => (await fetch('/api/auth/me')).status), 200);
          assert.equal((await https(ctx.fixture, 'DELETE', tlsBase + route, h)).status, 428);
          assert.equal(
            execFileSync('docker', ['exec', restoredId, 'cat', '/app/profiles/clean/bytes'], {
              encoding: 'utf8',
            }),
            'original',
          );
          noLegacy(ctx);
          st.diagnostic(
            'native → guard/private TS → native: original browser session and bytes retained; AI environment inherited; DELETE 503 then 428',
          );
        } finally {
          await browser.close();
        }
      });
  },
);

test(
  'formal handback fences a prior Go process delayed Redis publication before frozen TS refreshes',
  { timeout: 300000 },
  async (t) => {
    const ctx = buildFixture(t),
      candidate = ctx.fixture.binary,
      invalidation = process.env.WEIBO_HANDOFF_LATE_CACHE === 'invalidation';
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
    try {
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
      const prior = (await pg.query('select data from proxy_cache where cache_key=$1', ['100:' + url]))
        .rows[0];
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
      const bindingFiles: string[] = [];
      if (process.env.WEIBO_HANDOFF_BINDING === '1') {
        const otherService = join(ctx.dir, 'redis-other.yaml');
        writeFileSync(otherService, 'services:\n  redis-other:\n    image: redis:7.4-alpine\n');
        await arun([...native, otherService], 'up', '-d', '--pull', 'never', '--no-build', 'redis-other');
        const otherID = ctx.run([...native, otherService], 'ps', '-q', 'redis-other'),
          otherIP = inspect(otherID).NetworkSettings.Networks[ctx.project + '_default'].IPAddress;
        const db1 = createClient({ url: redisURL + '/1' }),
          other = createClient({ url: 'redis://' + otherIP + ':6379' });
        await db1.connect();
        await other.connect();
        try {
          for (const c of [db1, other]) {
            await c.set('proxy_cache:100:' + url, 'other business cache');
            await c.set('unrelated', 'keep');
          }
          const nativeBefore = await raw.get('proxy_cache:100:' + url),
            masterKeys = (await raw.keys('proxy_cache_generation:*')).sort(),
            masters = await Promise.all(masterKeys.map((k) => raw.get(k)));
          for (const [service, target, label] of [
            ['viewer', relay.url + '/1', 'guard DB1'],
            ['both', relay.url + '/1', 'guard and TS DB1, original DB0'],
            ['viewer-rollback', relay.url + '/1', 'TS effective config DB1'],
            ['viewer', 'redis://redis-other:6379', 'guard other instance DB0'],
            ['viewer-rollback', 'redis://redis-other:6379', 'TS other instance DB0'],
          ] as const) {
            const configFile = join(fixtures, 'wrong.json');
            writeFileSync(configFile, JSON.stringify({ ...cfg, redisUrl: target }));
            const override = join(ctx.dir, 'wrong.yaml');
            writeFileSync(
              override,
              'services:\n' +
                (service === 'both' ? ['viewer', 'viewer-rollback'] : [service])
                  .map(
                    (name) =>
                      '  ' +
                      name +
                      ':\n' +
                      (name === 'viewer'
                        ? '    volumes: ' +
                          JSON.stringify([configFile + ':/app/config/config.yaml:ro']) +
                          '\n'
                        : '    environment:\n      WEIBO_CHAT_CONFIG: /fixture/wrong.json\n'),
                  )
                  .join(''),
            );
            const refused = await handback(ctx, [transport, otherService, override]).done;
            record(t, label, refused);
            assert.notEqual(refused.code, 0);
            assert.match(refused.text, /Redis instance or logical DB differs/);
            assert.doesNotMatch(refused.text, /draining:/);
            assert.equal(ctx.run(native, 'ps', '-q', 'viewer'), nativeID);
            assert.equal(ctx.run(native, 'ps', '-q', 'nginx'), nativeNginx);
            assert.equal(inspect(nativeID).State.Running, true);
            assert.equal((await https(ctx.fixture, 'GET', nativeTLS + '/api/auth/me', h)).status, 200);
            assert.equal(await raw.get('proxy_cache:100:' + url), nativeBefore);
            assert.deepEqual(await Promise.all(masterKeys.map((k) => raw.get(k))), masters);
            for (const c of [db1, other]) {
              assert.equal(await c.get('proxy_cache:100:' + url), 'other business cache');
              assert.equal(await c.get('unrelated'), 'keep');
              assert.deepEqual(await c.keys('proxy_cache_generation:*'), []);
            }
            const pgRow = (await pg.query('select data from proxy_cache where cache_key=$1', ['100:' + url]))
              .rows[0];
            if (invalidation) assert.equal(pgRow, undefined);
            else assert.ok(pgRow.data.equals(colors[1]));
          }
          const savedConfig = readFileSync(ctx.config);
          try {
            writeFileSync(ctx.config, JSON.stringify({ ...cfg, redisUrl: relay.url + '/1' }));
            const refused = await handback(ctx, [transport]).done;
            record(t, 'disk changed after native startup', refused);
            assert.notEqual(refused.code, 0);
            assert.match(refused.text, /Redis instance or logical DB differs/);
            assert.doesNotMatch(refused.text, /draining:/);
            assert.equal((await https(ctx.fixture, 'GET', nativeTLS + '/api/auth/me', h)).status, 200);
          } finally {
            writeFileSync(ctx.config, savedConfig);
          }
          // Change only the TS-selected config after the first proof and while an
          // accepted native write holds draining open. The second proof must fail.
          const lateConfig = join(fixtures, 'late.json'),
            lateYaml = join(ctx.dir, 'late.yaml');
          writeFileSync(lateConfig, JSON.stringify(cfg));
          writeFileSync(
            lateYaml,
            'services:\n  viewer-rollback:\n    environment:\n      WEIBO_CHAT_CONFIG: /fixture/late.json\n',
          );
          const locker = await pg.connect();
          await locker.query('begin');
          await locker.query("select account_id from accounts where account_id='100' for update");
          const pending = request(
            'http://' + ctx.run(native, 'port', 'viewer', '8787'),
            '/api/admin/accounts/100',
            'PATCH',
            { label: 'accepted before late Redis mismatch' },
            h,
          );
          let lateJob: HandbackJob | undefined;
          try {
            await until(
              async () =>
                Boolean(
                  (
                    await pg.query(
                      "select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and application_name='weibogroup-viewer'",
                    )
                  ).rowCount,
                ),
              'native write blocked',
            );
            lateJob = handback(ctx, [transport, lateYaml]);
            let early: HandbackResult | undefined;
            void lateJob.done.then((value) => {
              early = value;
            });
            await until(
              () => lateJob!.text().includes('draining:') || Boolean(early),
              'matching first binding proof',
              30000,
            );
            assert.match(lateJob.text(), /draining:/, lateJob.text());
            writeFileSync(lateConfig, JSON.stringify({ ...cfg, redisUrl: relay.url + '/1' }));
          } finally {
            await locker.query('rollback');
            locker.release();
            await pending.catch(() => undefined);
          }
          check(await pending, 200);
          const lateResult = await lateJob!.done;
          record(t, 'TS binding changed during drain', lateResult);
          assert.notEqual(lateResult.code, 0);
          assert.match(lateResult.text, /Redis instance or logical DB differs/);
          noLegacy(ctx);
          assert.equal(inspect(nativeID).State.Running, false);
          assert.deepEqual(await Promise.all(masterKeys.map((k) => raw.get(k))), masters);
          for (const c of [db1, other]) {
            assert.equal(await c.get('proxy_cache:100:' + url), 'other business cache');
            assert.equal(await c.get('unrelated'), 'keep');
          }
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
          assert.equal(
            (
              await https(
                ctx.fixture,
                'GET',
                'https://' + ctx.run(native, 'port', 'nginx', '8443') + '/api/auth/me',
                h,
              )
            ).status,
            200,
          );
          // Alias and explicit DB0 are equivalent; REDIS_URL is intentionally not a
          // viewer config override in either actual loader.
          const alias = join(fixtures, 'alias.json');
          writeFileSync(alias, JSON.stringify({ ...cfg, redisUrl: 'redis://redis:6379/0' }));
          const aliasYaml = join(ctx.dir, 'alias.yaml');
          writeFileSync(
            aliasYaml,
            'services:\n' +
              ['viewer', 'viewer-rollback']
                .map(
                  (name) =>
                    '  ' +
                    name +
                    ':\n    volumes: ' +
                    JSON.stringify([alias + ':/app/config/config.yaml:ro']) +
                    '\n    environment:\n      REDIS_URL: redis://redis-other:6379/1\n',
                )
                .join(''),
          );
          bindingFiles.push(otherService, aliasYaml);
        } finally {
          await db1.quit();
          await other.quit();
        }
      }
      if (process.env.WEIBO_HANDOFF_BULK === '1') {
        // Two existing real images plus 3199 synthetic archive entries = 3201.
        await pg.query(
          "insert into proxy_cache(cache_key,content_type,data,expires_at) select '100:bulk-'||lpad(i::text,5,'0'),'image/png',$1,null from generate_series(1,3199) i",
          [colors[0]],
        );
        const bulkKeys = (await pg.query('select cache_key from proxy_cache order by cache_key')).rows.map(
          (r) => r.cache_key,
        );
        assert.equal(bulkKeys.length, 3201);
        for (const k of bulkKeys)
          await raw.set(
            'proxy_cache:' + k,
            JSON.stringify({ ct: 'image/png', d: colors[0].toString('base64'), p: true }),
          );
        let pgDigest = (
          await pg.query(
            "select md5(string_agg(to_jsonb(t)::text,'' order by cache_key)) digest from proxy_cache t",
          )
        ).rows[0].digest;
        await raw.configSet('maxmemory-policy', 'allkeys-lru');
        try {
          const refused = await handback(ctx, [transport]).done;
          assert.notEqual(refused.code, 0);
          assert.doesNotMatch(refused.text, /draining:/);
          assert.equal(inspect(nativeID).State.Running, true);
          assert.equal((await https(ctx.fixture, 'GET', nativeTLS + '/api/auth/me', h)).status, 200);
        } finally {
          await raw.configSet('maxmemory-policy', 'noeviction');
        }
        relay.setEvalDelay(12);
        let batches = 0;
        const failBatch = (parts: Buffer[]) => {
          if (
            parts[0]?.toString().toUpperCase() === 'EVAL' &&
            parts[1]?.toString().includes('for i=3,#KEYS,2')
          )
            return ++batches === 7;
          return false;
        };
        if (process.env.WEIBO_HANDOFF_LOST_FINISH === '1')
          relay.dropReplyWhen(
            (parts) =>
              parts[0]?.toString().toUpperCase() === 'EVAL' &&
              parts[1]?.toString().includes("redis.call('SET',KEYS[1],ARGV[3])"),
          );
        else if (process.env.WEIBO_HANDOFF_LOST_ACK === '1') relay.dropReplyWhen(failBatch);
        else relay.rejectWhen(failBatch);
        const failed = await handback(ctx, [transport]).done;
        record(t, '3201 partial retirement', failed);
        assert.notEqual(failed.code, 0);
        noLegacy(ctx);
        assert.equal(inspect(nativeID).State.Status, 'exited');
        assert.equal(inspect(nativeNginx).State.Status, 'exited');
        const master = (await raw.keys('proxy_cache_generation:*')).find((k) => !k.endsWith(':retirement'))!;
        const checkpoint = JSON.parse((await raw.get(master + ':retirement'))!);
        assert.equal(checkpoint.complete, process.env.WEIBO_HANDOFF_LOST_FINISH === '1');
        assert.equal(
          checkpoint.count,
          process.env.WEIBO_HANDOFF_LOST_FINISH === '1'
            ? 3201
            : process.env.WEIBO_HANDOFF_LOST_ACK === '1'
              ? 896
              : 768,
        );
        assert.equal(await raw.get(master), checkpoint.complete ? checkpoint.legacy : checkpoint.generation);
        assert.equal(await raw.get(untouched), 'other-app');
        relay.rejectWhen(() => false);
        relay.dropReplyWhen(() => false);
        assert.equal(
          (
            await pg.query(
              "select md5(string_agg(to_jsonb(t)::text,'' order by cache_key)) digest from proxy_cache t",
            )
          ).rows[0].digest,
          pgDigest,
        );
        // Keep the same 12ms delay. Normal handback resumes the stopped original;
        // no native restart and no manual per-key repair or generation reset.
        t.diagnostic(
          'partial checkpoint count=' +
            checkpoint.count +
            ' generation=' +
            checkpoint.generation +
            '; retry retains 12ms per EVAL',
        );
        if (process.env.WEIBO_HANDOFF_ARCHIVE_MUTATION === '1') {
          // A PG-only producer changed an unprocessed key while the failed attempt
          // was stopped. It now sorts before the saved cursor; verification must
          // still seal it without touching the neighboring application's key.
          await pg.query(
            "update proxy_cache set cache_key='100:000-late-avatar' where cache_key='100:bulk-03199'",
          );
          bulkKeys[bulkKeys.indexOf('100:bulk-03199')] = '100:000-late-avatar';
          pgDigest = (
            await pg.query(
              "select md5(string_agg(to_jsonb(t)::text,'' order by cache_key)) digest from proxy_cache t",
            )
          ).rows[0].digest;
          t.diagnostic(
            'PG-only producer moved one unprocessed key before the saved cursor; archive remains 3201 rows',
          );
        }
        const alreadySealed = 'proxy_cache:' + bulkKeys.find((k) => k === '100:bulk-00001')!,
          replayValue = JSON.stringify({
            ct: 'image/png',
            d: colors[0].toString('base64'),
            p: true,
            proof: 'cache-refilled-after-checkpoint',
          });
        await raw.set(alreadySealed, replayValue);
        (ctx as any).retirementCheckpoint = {
          master,
          ...checkpoint,
          bulkKeys,
          pgDigest,
          alreadySealed,
          replayValue,
        };
      }
      const result = await handback(ctx, [transport, ...bindingFiles]).done;
      record(t, 'media generation handback', result);
      assert.equal(result.code, 0, result.text);
      if (process.env.WEIBO_HANDOFF_BULK === '1')
        assert.match(result.text, /resuming: using original final drain proof/);
      else assert.match(result.text, /drained viewer .* wait=0 exit=0/);
      assert.match(result.text, /media handoff: retired generation=legacy:/);
      if (process.env.WEIBO_HANDOFF_BULK === '1') {
        const saved = (ctx as any).retirementCheckpoint,
          done = JSON.parse((await raw.get(saved.master + ':retirement'))!);
        if (!saved.complete) assert.equal(done.generation, saved.generation);
        assert.equal(done.legacy, saved.legacy);
        assert.notEqual(done.attempt, saved.attempt);
        assert.equal(await raw.get(saved.alreadySealed), saved.replayValue);
        assert.equal(done.complete, true);
        assert.equal(done.count, 3201);
        assert.equal(
          (
            await pg.query(
              "select md5(string_agg(to_jsonb(t)::text,'' order by cache_key)) digest from proxy_cache t",
            )
          ).rows[0].digest,
          saved.pgDigest,
        );
        assert.equal(await raw.get(saved.master), done.legacy);
        for (const k of saved.bulkKeys) assert.equal(await raw.get('proxy_cache_fence:' + k), done.legacy);
        t.diagnostic('3201/3201 fences verified, same generation resumed and complete; PG rows unchanged');
      }
      const tls = 'https://' + ctx.run(guarded, 'port', 'nginx', '8443');
      // Frozen TS is now the actual handler, through the official guard and HTTPS.
      // The binary-safe HTTP client uses the real published guard port; HTTPS is
      // separately checked for authentication and keyed-write rejection below.
      const legacy = 'http://' + ctx.run(guarded, 'port', 'viewer', '8787');
      color = 2;
      assert.ok((await bytes(legacy, '100', true)).equals(colors[2]));
      const cacheKey = 'proxy_cache:100:' + url;
      await until(async () => {
        const value = await raw.get(cacheKey);
        return Boolean(value && Buffer.from(JSON.parse(value).d, 'base64').equals(colors[2]));
      }, 'frozen TS L1 green before releasing old command');
      assert.ok(Buffer.from(JSON.parse((await raw.get(cacheKey))!).d, 'base64').equals(colors[2]));
      await relay.release(); // Redis actually answered the command from the exited Go.
      assert.ok(
        (
          await pg.query('select data from proxy_cache where cache_key=$1', ['100:' + url])
        ).rows[0].data.equals(colors[2]),
      );
      assert.ok(Buffer.from(JSON.parse((await raw.get(cacheKey))!).d, 'base64').equals(colors[2]));
      assert.ok((await bytes(legacy, '100')).equals(colors[2]));
      assert.ok((await bytes(legacy, '300')).equals(colors[0]));
      assert.equal(calls, 4);
      assert.equal(await raw.get(untouched), 'other-app');
      assert.equal(await raw.get('unrelated:business'), 'keep');
      const rejected = await https(
        ctx.fixture,
        'POST',
        tls + '/api/ui/accounts/100/groups/200/messages',
        { ...h, 'content-type': 'application/json', 'Idempotency-Key': 'first-legacy' },
        JSON.stringify({ content: 'must not dispatch' }),
      );
      assert.equal(rejected.status, 503);
      assert.equal(JSON.parse(rejected.text).code, 'LEGACY_KEYED_SEND_UNAVAILABLE');
      assert.equal(calls, 4);
      assert.equal((await https(ctx.fixture, 'GET', tls + '/api/auth/me', h)).status, 200);
      const generations = (await raw.keys('proxy_cache_generation:*')).filter(
        (k) => !k.endsWith(':retirement'),
      );
      assert.equal(generations.length, 1);
      await raw.del(generations[0]);
      const blocked = await fetch(legacy + path('100', true), { headers: h });
      assert.equal(blocked.status, 503);
      assert.equal((await blocked.json()).code, 'MEDIA_HANDOFF_UNCONFIRMED');
      assert.equal(calls, 4);
      const rerun = await handback(ctx, [transport, ...bindingFiles]).done;
      record(t, 'duplicate media handback', rerun);
      assert.equal(rerun.code, 0, rerun.text);
      const firstGeneration = result.text.match(/retired generation=(legacy:[a-f0-9-]+)/)![1],
        secondGeneration = rerun.text.match(/retired generation=(legacy:[a-f0-9-]+)/)![1];
      assert.notEqual(firstGeneration, secondGeneration);
      // Recovery drains the private TS writer before selecting native groups.
      await arun(guarded, 'stop', '--timeout', '-1', 'nginx', 'viewer', 'viewer-rollback');
      await arun(
        [...native, transport],
        'up',
        '-d',
        '--pull',
        'never',
        '--no-build',
        '--wait',
        '--remove-orphans',
        'viewer',
        'nginx',
      );
      const restored = 'http://' + ctx.run(native, 'port', 'viewer', '8787');
      assert.ok((await bytes(restored, '100', true)).equals(colors[2]));
      assert.equal(calls, 5);
      t.diagnostic(
        (invalidation ? 'late first invalidation' : 'late publication') +
          ': old Go blue HTTP=503 exit=0; frozen TS green HTTP=200; late Redis reply drained; PG/L1/GET green, other account red; provider=4, native recovery=5; duplicate handback changes generation and unrelated keys unchanged',
      );
    } finally {
      await pg.end();
      await raw.quit();
      await relay.close();
      for (const s of tunnels) s.destroy();
      await Promise.all([
        new Promise<void>((r) => proxy.close(() => r())),
        new Promise<void>((r) => source.close(() => r())),
      ]);
    }
  },
);
