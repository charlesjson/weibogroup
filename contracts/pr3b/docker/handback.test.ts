// Real opt-in Compose handback. Each project owns its PG, Redis, volumes,
// certificates and loopback-only ports. The in-place test drives the actual
// docker/handback.sh flow against a running native Viewer and nginx; the
// cold-start test boots the overlay from scratch. Run after building the
// static Viewer.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join, resolve } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { type TestContext, test } from 'node:test';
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
${nativeCommand ? '    command: ["/app/bin/native-viewer", "-host", "0.0.0.0", "-config", "/app/config/config.yaml", "-groups", "identity,account-management,directory,health,static,docs,messages,history,unread"]\n' : ''}    ports: !override ["127.0.0.1::8787"]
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
  return { project, profiles, cert, fixture, native, yaml, run, root, overlay, dir };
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
      assert.match(script, /drained viewer [0-9a-f]+ exit=0/);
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
      assert.match(rerun, /drained viewer [0-9a-f]+ exit=0/);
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
