// Real opt-in Compose handback. Each project owns its PG, Redis, volumes,
// certificates and loopback-only ports. The in-place test drives the actual
// docker/handback.sh flow against a running native Viewer and nginx; the
// cold-start test boots the overlay from scratch. Run after building the
// static Viewer.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { type IncomingHttpHeaders, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join, resolve } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { type TestContext, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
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

function writeFixture(
  file: string,
  fixture: Fixture,
  mounts: string[],
  settings: object,
  user: string,
  nativeCommand: boolean,
  certs: string,
) {
  const shared = `services:
  postgres:
    ports: !override ["127.0.0.1::5432"]
  redis:
    image: redis:7.4-alpine
`;
  const viewerMounts = JSON.stringify([
    ...mounts,
    fixture.binary + (nativeCommand ? ':/app/bin/native-viewer:ro' : ':/app/bin/handback-viewer:ro'),
    // The native selection serves the built OpenAPI documents; handback does not.
    ...(nativeCommand ? [resolve('dist/viewer-docs') + ':/app/dist/viewer-docs:ro'] : []),
  ]);
  writeFileSync(
    file,
    shared +
      `  viewer:
    image: ${fixture.image}
    build: !reset null
${nativeCommand ? '    command: ["/app/bin/native-viewer", "-host", "0.0.0.0", "-config", "/app/config/config.yaml", "-handoff-dir", "/tmp/weibogroup-viewer-handoff", "-groups", "identity,account-management,directory,health,static,docs,messages,history,unread"]\n' : ''}    ports: !override ["127.0.0.1::8787"]
    volumes: !override ${viewerMounts}
    environment: !override ${JSON.stringify(settings)}
    user: "${user}"
  viewer-rollback:
    image: ${fixture.image}
    build: !reset null
    ports: !reset []
    volumes: !override ${JSON.stringify(mounts)}
    environment: !override ${JSON.stringify(settings)}
    user: "${user}"
  nginx:
    ports: !override ["127.0.0.1::8443"]
    volumes: !override ${JSON.stringify([resolve('nginx/nginx.conf') + ':/etc/nginx/conf.d/default.conf:ro', certs + ':/etc/nginx/certs:ro'])}
`,
  );
}

function buildFixture(t: TestContext) {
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
    process.env.WEIBO_CHAT_TEST_STATIC_VIEWER_BIN || 'dist/bin/weibogroup-viewer-static',
  );
  const fixture: Fixture = {
    cert,
    image,
    binary,
    env: { ...process.env, WG_HANDBACK_BINARY: binary, WG_ROLLBACK_VIEWER_IMAGE: image },
  };
  const config = join(dir, 'config.json'),
    native = join(dir, 'native.yaml'),
    yaml = join(dir, 'handback.yaml');
  const mounts = [config + ':/app/config/config.yaml:ro', profiles + ':' + profiles];
  const settings = { WEIBOGROUP_EDITION: 'standalone', LOG_DIR: '/tmp/logs', REGISTRATION_ENABLED: 'true' };
  const user = process.getuid!() + ':' + process.getgid!();
  writeFixture(native, fixture, mounts, settings, user, true, certs);
  writeFixture(yaml, fixture, mounts, settings, user, false, certs);
  writeFileSync(
    config,
    JSON.stringify({
      webPort: 8787,
      databaseUrl: 'postgres://postgres:postgres@postgres:5432/weibogroup',
      redisUrl: 'redis://redis:6379',
      profilesRootDir: profiles,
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
  const root = resolve('docker-compose.yml');
  const overlay = resolve('docker/compose.viewer-handback.yaml');
  // Include the overlay so its dedicated network is always removed too.
  teardown = () => run([root, overlay, yaml], 'down', '--volumes', '--remove-orphans', '--timeout', '15');
  return { project, profiles, cert, fixture, native, yaml, run, root, overlay, dir, config };
}

// Attribute order in Set-Cookie is not fixed; match the Secure attribute itself.
function secureSession(cookies: string[]): string | undefined {
  return cookies.find((c: string) => {
    const [name, ...attributes] = c.split(';');
    return name.trim().startsWith('wg_session=') && attributes.some((a) => a.trim() === 'Secure');
  });
}

const https = (fixture: Fixture, method: string, url: string, headers: Record<string, string>, body?: string) =>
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
            'Host: 127.0.0.1:' + port + '\r\n' +
            'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n' +
            'Origin: ' + origin + '\r\nCookie: ' + cookieHeader + '\r\n\r\n',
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

test(
  'the in-place handback flow keeps one guarded public entry and a private writer',
  { timeout: 480000 },
  async (t) => {
    const ctx = buildFixture(t);
    const { run, root, overlay, native, yaml, fixture } = ctx;
    const files = [root, overlay, yaml];
    run([root, native], 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'postgres', 'redis');
    const dsn = 'postgres://postgres:postgres@' + run([root, native], 'port', 'postgres', '5432') + '/weibogroup',
      pg = new Pool({ connectionString: dsn });
    try {
      run([root, native], 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'viewer', 'nginx');
      const direct = 'http://' + run([root, native], 'port', 'viewer', '8787');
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
      await pg.query(
        "insert into groups(account_id,group_id,name,updated_at) values($1,'7','original',1)",
        [id],
      );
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

      const viewerPort = run(files, 'port', 'viewer', '8787').split(':')[1];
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
      const resolved = execFileSync('docker', ['exec', nginxId, 'getent', 'hosts', 'viewer'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      const resolvedIp = resolved.split(/\s+/)[0];
      const viewerNets = JSON.parse(
        inspect(run(files, 'ps', '-q', 'viewer'), '{{json .NetworkSettings.Networks}}'),
      );
      assert.equal(resolvedIp, viewerNets[ctx.project + '_handback'].IPAddress);
      assert.notEqual(resolvedIp, rollbackNets[ctx.project + '_default'].IPAddress);
      // The name itself must not resolve from the public proxy: getent fails.
      assert.throws(() =>
        execFileSync('docker', ['exec', nginxId, 'getent', 'hosts', 'viewer-rollback'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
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
      assert.equal((await https(fixture, 'POST', tlsBase() + route + '/archive', { cookie: h.cookie })).status, 200);
      const snapshot = async () => ({
        rows: (
          await pg.query(
            'select a.label,m.content,g.name,a.archived_at is not null archived from accounts a join groups g using(account_id) join messages m using(account_id,group_id) where account_id=$1',
            [id],
          )
        ).rows,
        bytes: readFileSync(join(path, 'contents'), 'utf8'),
        receipts: (
          await pg.query('select settled,result is not null committed from viewer_account_purges')
        ).rows,
      });
      const saved = await snapshot();
      assert.deepEqual(saved.rows, [
        { label: 'replacement', content: 'replacement', name: 'replacement', archived: true },
      ]);

      // Both published entries close permanent deletion during handback.
      for (const auth of [h, confirmed]) {
        assert.equal(
          check(await request('http://127.0.0.1:' + viewerPort, route, 'DELETE', undefined, auth), 503).code,
          'ACCOUNT_PURGE_UNAVAILABLE',
        );
        const tlsReply = await https(fixture, 'DELETE', tlsBase() + route, auth);
        assert.equal(tlsReply.status, 503);
        assert.equal(JSON.parse(tlsReply.text).code, 'ACCOUNT_PURGE_UNAVAILABLE');
      }
      assert.deepEqual(await snapshot(), saved);
      assert.equal((await https(fixture, 'GET', tlsBase() + '/api/auth/me', { cookie: h.cookie })).status, 200);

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
      assert.equal(await wsStatus(fixture, nginxPort(), 'https://127.0.0.1:8443', session), 101);
      assert.equal(await wsStatus(fixture, nginxPort(), 'https://example.test', session), 403);
      // Direct connection and spoofed forwarded headers keep the old rules.
      check(
        await request(
          'http://127.0.0.1:' + viewerPort,
          '/api/auth/login',
          'POST',
          { username: 'spoof', password: 'wrong-password-for-audit' },
          { ...h, 'X-Forwarded-For': '9.9.9.9' },
        ),
        401,
      );
      check(
        await request('http://127.0.0.1:' + viewerPort, '/api/auth/login', 'POST', {
          username: 'direct',
          password: 'wrong-password-for-audit',
        }, h),
        401,
      );
      assert.equal(await auditIp('spoof'), await auditIp('direct'));
      assert.notEqual(await auditIp('spoof'), '9.9.9.9');
      assert.notEqual(await auditIp('spoof'), '10.213.7.5');
      const directRegister = await request('http://127.0.0.1:' + viewerPort, '/api/auth/register', 'POST', {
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
      assert.equal(await wsStatus(fixture, nginxPort(), 'https://127.0.0.1:8443', againSession), 101);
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
      assert.equal(await wsStatus(fixture, nginxPort(), 'https://127.0.0.1:8443', againSession), 101);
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
      run([root, native], 'up', '-d', '--pull', 'never', '--no-build', '--force-recreate', '--wait', '--remove-orphans', 'viewer', 'nginx');
      const nativeBase = 'http://' + run([root, native], 'port', 'viewer', '8787');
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
            'https://127.0.0.1:' + run([root, native], 'port', 'nginx', '8443').split(':')[1] + '/api/auth/status',
            {},
          )
        ).status,
        200,
      );
      t.diagnostic(
        'in-place flow: drained native Viewer exit=0, guarded HTTPS upstream, both entries 503, private writer unresolvable, Secure sessions, WS 101, receipt replay 200, idempotent rerun, failed precheck keeps serving',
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
  run(files, 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'postgres', 'redis', 'viewer', 'viewer-rollback', 'nginx');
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
  native: string;
  yaml: string;
  root: string;
  overlay: string;
  dir: string;
  config: string;
  run: (files: string[], ...args: string[]) => string;
}
interface HandbackResult { code: number | null; text: string }
interface HandbackJob { done: Promise<HandbackResult>; text: () => string }
function handback(ctx: ComposeFixture, extraFiles: string[] = []): HandbackJob {
  const proc = spawn('sh', [resolve('docker/handback.sh')], {
    env: { ...ctx.fixture.env, COMPOSE_PROJECT_NAME: ctx.project,
      COMPOSE_FILE: [ctx.root, ctx.overlay, ctx.yaml, ...extraFiles].join(':') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let text = '';
  proc.stdout.on('data', (s) => { text += s; });
  proc.stderr.on('data', (s) => { text += s; });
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
  try { await reply; return false; }
  catch { return true; }
  finally { req.destroy(); }
};
const noLegacy = (ctx: ComposeFixture) => {
  const ids = ctx.run([ctx.root, ctx.overlay, ctx.yaml], 'ps', '--all', '-q', 'viewer-rollback');
  if (ids) assert.equal(inspect(ids).State.Running, false, 'private writer must not be active');
};
async function register(ctx: ComposeFixture, username = 'owner') {
  const base = 'http://' + ctx.run([ctx.root, ctx.native], 'port', 'viewer', '8787');
  const res = await request(base, '/api/auth/register', 'POST', { username, password: password() });
  check(res, 201);
  return { base, h: { cookie: cookie(res) } };
}
function record(t: TestContext, label: string, result: { code: number | null; text: string }) {
  assert.ok(!result.text.includes('postgres://') && !result.text.includes('postgresql://'), 'no DSN in handback logs');
  t.diagnostic(label + ': exit=' + result.code + '\n' + result.text);
}

test('both published entries drain PG-blocked writes beyond ten seconds with complete replies', { timeout: 180000 }, async (t) => {
  const ctx = buildFixture(t), native = [ctx.root, ctx.native];
  ctx.run(native, 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'postgres', 'redis', 'viewer', 'nginx');
  const pg = new Pool({ connectionString: 'postgres://postgres:postgres@' + ctx.run(native, 'port', 'postgres', '5432') + '/weibogroup' });
  const lock = await pg.connect();
  let job: HandbackJob | undefined;
  try {
    const { base, h } = await register(ctx);
    const tlsBase = 'https://' + ctx.run(native, 'port', 'nginx', '8443');
    const viewerId = ctx.run(native, 'ps', '-q', 'viewer'), nginxId = ctx.run(native, 'ps', '-q', 'nginx');
    await lock.query('begin');
    await lock.query('lock table accounts in access exclusive mode');
    const direct = fetch(base + '/api/admin/accounts', {
      method: 'POST', headers: { ...h, 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: 'direct-drain', profileDir: join(ctx.profiles, 'direct-drain') }),
      signal: AbortSignal.timeout(60000),
    }).then(async (res) => { const data: unknown = await res.json(); return { status: res.status, data }; })
      .catch((error: unknown) => ({ status: 0, data: String(error) }));
    const tls = https(ctx.fixture, 'POST', tlsBase + '/api/admin/accounts', { ...h, 'content-type': 'application/json' },
      JSON.stringify({ accountId: 'https-drain', profileDir: join(ctx.profiles, 'https-drain') }))
      .catch((error: unknown) => ({ status: 0, text: String(error) }));
    await until(async () => Number((await pg.query("select count(*) n from pg_locks l join pg_stat_activity a using(pid) where datname=current_database() and relation='accounts'::regclass and not granted")).rows[0].n) === 2, 'both real writes entered PG');
    job = handback(ctx);
    await until(() => job!.text().includes('draining:'), 'initial preflight finished');
    await until(async () => (await closed(base)) && (await closed(tlsBase)), 'both listeners stop admission');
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
    const counts = (await pg.query("select account_id,count(*)::int n from accounts group by account_id order by account_id")).rows;
    assert.deepEqual(counts, [{ account_id: 'direct-drain', n: 1 }, { account_id: 'https-drain', n: 1 }]);
    const oldBase = 'https://' + ctx.run([ctx.root, ctx.overlay, ctx.yaml], 'port', 'nginx', '8443');
    const readback = await https(ctx.fixture, 'GET', oldBase + '/api/admin/accounts', h);
    assert.equal(readback.status, 200);
    const payload: unknown = JSON.parse(readback.text);
    assert.ok(payload && typeof payload === 'object' && 'accounts' in payload && Array.isArray(payload.accounts));
    const ids = payload.accounts.map((account: unknown) => {
      assert.ok(account && typeof account === 'object' && 'accountId' in account && typeof account.accountId === 'string');
      return account.accountId;
    });
    assert.deepEqual(ids.sort(), ['direct-drain', 'https-drain']);
  } finally {
    await lock.query('rollback').catch(() => {});
    lock.release();
    if (job) await job.done;
    await pg.end();
  }
});

test('the final check catches a newly registered purge in the effective business database and schema', { timeout: 240000 }, async (t) => {
  const ctx = buildFixture(t), native = [ctx.root, ctx.native];
  ctx.run(native, 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'postgres', 'redis');
  const host = ctx.run(native, 'port', 'postgres', '5432');
  const admin = new Pool({ connectionString: 'postgres://postgres:postgres@' + host + '/weibogroup' });
  await admin.query('create database business');
  await admin.query('create table viewer_account_purges(settled boolean)');
  const business = new Pool({ connectionString: 'postgres://postgres:postgres@' + host + '/business' });
  await business.query('create schema tenant');
  const businessDSN = 'postgres://postgres:postgres@postgres:5432/business?options=-c%20search_path%3Dtenant%2Cpublic';
  const envFile = join(ctx.dir, 'business.yaml');
  writeFileSync(envFile, `services:\n  viewer:\n    environment:\n      WEIBO_CHAT_DB_URL: ${JSON.stringify(businessDSN)}\n  viewer-rollback:\n    environment:\n      WEIBO_CHAT_DB_URL: ${JSON.stringify(businessDSN)}\n`);
  native.push(envFile);
  const pg = new Pool({ connectionString: 'postgres://postgres:postgres@' + host + '/business?options=-c%20search_path%3Dtenant%2Cpublic' });
  const lock = await pg.connect(), gate = await pg.connect();
  let job: HandbackJob | undefined;
  try {
    ctx.run(native, 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'viewer', 'nginx');
    await business.query('create table public.accounts(account_id text); create table public.viewer_account_instances(instance_id uuid); create table public.viewer_account_purges(settled boolean)');
    const { base, h } = await register(ctx);
    const id = 'late-purge', path = join(ctx.profiles, id), route = '/api/admin/accounts/' + id;
    check(await request(base, '/api/admin/accounts', 'POST', { accountId: id, profileDir: path }, h), 200);
    mkdirSync(path); writeFileSync(join(path, 'original'), 'preserve the actual staged bytes');
    check(await request(base, route + '/archive', 'POST', undefined, h), 200);
    const confirmed = await displayedPurge(base, id, h);
    await pg.query(`create function fail_purge() returns trigger language plpgsql as $$begin perform pg_advisory_xact_lock(4192387); raise exception 'isolated rollback'; end$$;
      create trigger fail_purge before delete on accounts for each row execute function fail_purge()`);
    await gate.query('select pg_advisory_lock(4192387)');
    await lock.query('begin'); await lock.query('lock table viewer_account_instances in access exclusive mode');
    const reply = fetch(base + route, { method: 'DELETE', headers: confirmed, signal: AbortSignal.timeout(60000) })
      .then(async (res) => { const data: unknown = await res.json(); return { status: res.status, data }; })
      .catch((error: unknown) => ({ status: 0, data: String(error) }));
    await until(async () => (await pg.query("select exists(select 1 from pg_locks where relation='viewer_account_instances'::regclass and not granted) waiting")).rows[0].waiting, 'DELETE accepted before its intent exists');
    const viewerId = ctx.run(native, 'ps', '-q', 'viewer');
    job = handback(ctx, [envFile]);
    await until(() => job!.text().includes('draining:'), 'preflight zero on the effective connection');
    assert.match(job.text(), /preflight: unsettled=0/);
    await until(() => closed(base), 'original writer listener closed');
    await lock.query('rollback');
    await until(async () => readdirSync(ctx.profiles).some((n) => n.startsWith(id + '.deleting-')), 'real purge moved the bytes');
    const staged = readdirSync(ctx.profiles).find((n) => n.startsWith(id + '.deleting-'))!;
    mkdirSync(path); writeFileSync(join(path, 'occupied'), 'retain this conflict too');
    await gate.query('select pg_advisory_unlock(4192387)');
    const purgeReply = await reply;
    assert.equal(purgeReply.status, 503, JSON.stringify(purgeReply.data));
    assert.ok(purgeReply.data && typeof purgeReply.data === 'object' && 'code' in purgeReply.data);
    assert.equal(purgeReply.data.code, 'PROFILE_RECOVERY_PENDING');
    const result = await job.done; record(t, 'preflight zero, final pending in business/tenant', result);
    assert.notEqual(result.code, 0); assert.match(result.text, /final: unsettled=1/);
    assert.ok(!result.text.includes('handback complete'));
    noLegacy(ctx);
    assert.equal((await admin.query('select count(*)::int n from viewer_account_purges where not settled')).rows[0].n, 0);
    assert.equal((await business.query('select count(*)::int n from viewer_account_purges where not settled')).rows[0].n, 0);
    assert.equal((await pg.query('select count(*)::int n from viewer_account_purges where not settled')).rows[0].n, 1);
    assert.equal(readFileSync(join(ctx.profiles, staged, 'original'), 'utf8'), 'preserve the actual staged bytes');
    assert.equal(readFileSync(join(path, 'occupied'), 'utf8'), 'retain this conflict too');

    // Restart exactly the original protected binary while nginx remains shut.
    execFileSync('docker', ['start', viewerId]);
    const recoverBase = 'http://' + ctx.run(native, 'port', 'viewer', '8787');
    await until(async () => { try { return (await request(recoverBase, '/health/ready')).status === 200; } catch { return false; } }, 'native recovery listener');
    const pending = await handback(ctx, [envFile]).done; record(t, 'initial check sees actual pending receipt', pending);
    assert.notEqual(pending.code, 0); assert.match(pending.text, /preflight: unsettled=1/); noLegacy(ctx);
    renameSync(path, path + '.occupied');
    check(await request(recoverBase, route + '/restore', 'POST', undefined, h), 200);
    assert.equal(readFileSync(join(path, 'original'), 'utf8'), 'preserve the actual staged bytes');
    assert.equal(existsSync(join(ctx.profiles, staged)), false);
    assert.equal((await pg.query('select count(*)::int n from viewer_account_purges where not settled')).rows[0].n, 0);
    await pg.query('drop trigger fail_purge on accounts; drop function fail_purge()');

    // The same server/database with another search_path is not the same target.
    const wrongSchema = join(ctx.dir, 'wrong-schema.yaml');
    writeFileSync(wrongSchema, 'services:\n  viewer-rollback:\n    environment:\n      WEIBO_CHAT_DB_URL: "postgres://postgres:postgres@postgres:5432/business"\n');
    const mismatch = await handback(ctx, [envFile, wrongSchema]).done; record(t, 'legacy public schema mismatch', mismatch);
    assert.notEqual(mismatch.code, 0); assert.match(mismatch.text, /differs from native/); noLegacy(ctx);
    const success = await handback(ctx, [envFile]).done; record(t, 'native recovery followed by safe rerun', success);
    assert.equal(success.code, 0, success.text);
    assert.equal(readFileSync(join(path, 'original'), 'utf8'), 'preserve the actual staged bytes');
  } finally {
    await lock.query('rollback').catch(() => {}); await gate.query('select pg_advisory_unlock_all()').catch(() => {});
    lock.release(); gate.release(); if (job) await job.done;
    await Promise.all([pg.end(), business.end(), admin.end()]);
  }
});

test('nonzero native and nginx exits block the private writer', { timeout: 240000 }, async (t) => {
  const ctx = buildFixture(t), native = [ctx.root, ctx.native];
  const wrapper = join(ctx.dir, 'exit17.cjs'), wrapYaml = join(ctx.dir, 'exit17.yaml');
  writeFileSync(wrapper, `const {spawn}=require('child_process'); const p=spawn('/app/bin/native-viewer',process.argv.slice(2),{stdio:'inherit'}); process.on('SIGTERM',()=>p.kill('SIGTERM')); p.on('exit',()=>process.exit(17));`);
  writeFileSync(wrapYaml, `services:\n  viewer:\n    command: ["node", "/tmp/exit17.cjs", "-host", "0.0.0.0", "-config", "/app/config/config.yaml", "-handoff-dir", "/tmp/weibogroup-viewer-handoff", "-groups", "identity,account-management,health,static,docs,directory,history,messages,unread"]\n    volumes:\n      - ${JSON.stringify(wrapper + ':/tmp/exit17.cjs:ro')}\n`);
  ctx.run([...native, wrapYaml], 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'postgres', 'redis', 'viewer', 'nginx');
  const rejected = await handback(ctx).done; record(t, 'native wrapper exits 17', rejected);
  assert.notEqual(rejected.code, 0); assert.match(rejected.text, /wait=17 exit=17/); noLegacy(ctx);
  ctx.run(native, 'up', '-d', '--pull', 'never', '--no-build', '--force-recreate', '--wait', 'viewer', 'nginx');
  const pg = new Pool({ connectionString: 'postgres://postgres:postgres@' + ctx.run(native, 'port', 'postgres', '5432') + '/weibogroup' });
  const lock = await pg.connect();
  let job: HandbackJob | undefined;
  try {
    const { base, h } = await register(ctx);
    const tlsBase = 'https://' + ctx.run(native, 'port', 'nginx', '8443');
    await lock.query('begin'); await lock.query('lock table accounts in access exclusive mode');
    const reply = https(ctx.fixture, 'POST', tlsBase + '/api/admin/accounts', { ...h, 'content-type': 'application/json' },
      JSON.stringify({ accountId: 'forced-nginx', profileDir: join(ctx.profiles, 'forced-nginx') })).catch(() => ({ status: 0 }));
    await until(async () => (await pg.query("select exists(select 1 from pg_locks where relation='accounts'::regclass and not granted) waiting")).rows[0].waiting, 'HTTPS request admitted');
    job = handback(ctx);
    await until(() => job!.text().includes('draining:'), 'stop commands launched');
    await until(() => closed(base), 'native admission closed');
    const nginxId = ctx.run(native, 'ps', '-q', 'nginx');
    execFileSync('docker', ['kill', '--signal=KILL', nginxId]);
    await lock.query('rollback'); await reply;
    const result = await job.done; record(t, 'nginx forcibly killed while draining', result);
    assert.notEqual(result.code, 0); assert.match(result.text, /drained nginx .* wait=137 exit=137/); noLegacy(ctx);
    assert.ok(!result.text.includes('handback complete'));
  } finally {
    await lock.query('rollback').catch(() => {}); lock.release(); if (job) await job.done; await pg.end();
  }
});

test('both real entry probes reject wrong status, code, maintenance bodies and network errors', { timeout: 600000 }, async (t) => {
  const ctx = buildFixture(t), native = [ctx.root, ctx.native];
  ctx.run(native, 'up', '-d', '--pull', 'never', '--no-build', '--wait', 'postgres', 'redis');
  // A candidate facade runs the real guard with its local status channel, but
  // corrupts the published probe reply. The private writer must never start.
  const facade = join(ctx.dir, 'facade.cjs');
  writeFileSync(facade, `const fs=require('fs'),http=require('http'),{spawn}=require('child_process');
    const cfg=JSON.parse(fs.readFileSync('/app/config/config.yaml'));cfg.webPort=8788;fs.writeFileSync('/tmp/facade.json',JSON.stringify(cfg));
    const p=spawn('/app/bin/handback-viewer',['-handback','-host','0.0.0.0','-config','/tmp/facade.json','-handoff-dir','/tmp/weibogroup-viewer-handoff','-legacy-url','http://viewer-rollback:8787'],{stdio:'inherit'});
    const counts={viewer:0,https:0};
    const server=http.createServer((req,res)=>{if(req.method==='DELETE'){const entry=req.headers['x-forwarded-proto']==='https'?'https':'viewer';counts[entry]++;let mode=process.env.PROBE_FAULT;
      if(mode.startsWith('final-'))mode=mode==='final-'+entry&&counts[entry]>1?'code':'good';
      if(mode==='network'){res.destroy();return;}res.writeHead(mode==='status'?200:503,{'content-type':'application/json'});res.end(mode==='code'?'{"code":"MAINTENANCE"}':mode==='html'?'<html>ACCOUNT_PURGE_UNAVAILABLE</html>':'{"code":"ACCOUNT_PURGE_UNAVAILABLE"}');return;}
      const q=http.request({host:'127.0.0.1',port:8788,path:req.url,method:req.method,headers:req.headers},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res);});q.on('error',()=>{res.writeHead(502);res.end();});req.pipe(q);});server.listen(8787,'0.0.0.0');
    process.on('SIGTERM',()=>{server.close();p.kill('SIGTERM');});p.on('exit',code=>process.exit(code));`);
  for (const entry of ['viewer', 'https'] as const) for (const fault of ['status', 'code', 'html', 'network'] as const) {
    await t.test(entry + ':' + fault, async (st) => {
      ctx.run(native, 'up', '-d', '--pull', 'never', '--no-build', '--force-recreate', '--wait', 'viewer', 'nginx');
      const faultYaml = join(ctx.dir, 'fault.yaml');
      if (entry === 'viewer') {
        writeFileSync(faultYaml, `services:\n  viewer:\n    command: ["node", "/tmp/facade.cjs"]\n    environment:\n      PROBE_FAULT: ${fault}\n    volumes:\n      - ${JSON.stringify(facade + ':/tmp/facade.cjs:ro')}\n`);
      } else {
        const nginx = join(ctx.dir, 'fault.conf');
        const response = fault === 'status' ? `return 200 '{"code":"ACCOUNT_PURGE_UNAVAILABLE"}';` : fault === 'code' ? `return 503 '{"code":"MAINTENANCE"}';` : fault === 'html' ? `return 503 '<html>ACCOUNT_PURGE_UNAVAILABLE</html>';` : 'return 444;';
        writeFileSync(nginx, readFileSync(resolve('nginx/nginx.conf'), 'utf8').replace('    location / {\n        proxy_pass http://viewer;', `    location = /api/admin/accounts/handback-probe { ${response} }\n    location / {\n        proxy_pass http://viewer;`));
        writeFileSync(faultYaml, `services:\n  nginx:\n    volumes:\n      - ${JSON.stringify(nginx + ':/etc/nginx/conf.d/default.conf:ro')}\n`);
      }
      const result = await handback(ctx, [faultYaml]).done; record(st, entry + ' ' + fault, result);
      assert.notEqual(result.code, 0); assert.match(result.text, /probe (requires|network failure)/);
      assert.ok(!result.text.includes('handback complete')); noLegacy(ctx);
      for (const service of ['viewer', 'nginx']) {
        const id = ctx.run([ctx.root, ctx.overlay, ctx.yaml], 'ps', '--all', '-q', service);
        assert.equal(inspect(id).State.Running, false, service + ' closed after failed probe');
      }
    });
  }
  for (const entry of ['viewer', 'https'] as const) await t.test('final:' + entry, async (st) => {
    ctx.run(native, 'up', '-d', '--pull', 'never', '--no-build', '--force-recreate', '--wait', 'viewer', 'nginx');
    const faultYaml = join(ctx.dir, 'final-fault.yaml');
    writeFileSync(faultYaml, `services:\n  viewer:\n    command: ["node", "/tmp/facade.cjs"]\n    environment:\n      PROBE_FAULT: final-${entry}\n    volumes:\n      - ${JSON.stringify(facade + ':/tmp/facade.cjs:ro')}\n`);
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
});
