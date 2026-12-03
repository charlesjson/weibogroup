import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { generateApiToken, hashApiToken, apiTokenPrefix } from '../src/api-token';
import { createTestDatabase } from '../src/db/testing';
import { poolOf } from '../src/testing/collector-matcher';
import { clientId, clientSecret, startOidcProvider } from './support/oidc-provider';

function digest(value: unknown) {
  const canonical = JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
  return createHash('sha256').update(canonical).digest('hex');
}

test('built Viewer serves released Swagger and the configured LazyCat routes', async (t) => {
  assert.ok(process.env.WEIBO_CHAT_TEST_DATABASE_URL, 'Set a dedicated PostgreSQL test URL');
  const dir = mkdtempSync(join(tmpdir(), 'viewer-startup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(resolve('drizzle-pg'), join(dir, 'drizzle-pg'));
  symlinkSync(resolve('public'), join(dir, 'public'));
  mkdirSync(join(dir, 'src/weibo'), { recursive: true });
  symlinkSync(resolve('src/weibo/certs'), join(dir, 'src/weibo/certs'));
  const cert = join(dir, 'cert.pem'),
    key = join(dir, 'key.pem');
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
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  );
  const publicBaseUrl = 'https://app.example.invalid';
  const provider = await startOidcProvider(publicBaseUrl, {
    cert: readFileSync(cert),
    key: readFileSync(key),
  });
  t.after(() => provider.close());
  const docs = JSON.parse(readFileSync('contracts/viewer/openapi.json', 'utf8'));
  const snapshots: Record<string, unknown> = {};
  for (const enabled of [false, true]) {
    const db = await createTestDatabase();
    const free = createServer().listen(0, '127.0.0.1');
    await once(free, 'listening');
    const address = free.address();
    assert.ok(address && typeof address === 'object');
    const port = address.port;
    await new Promise<void>((ok) => free.close(() => ok()));
    const config = join(dir, 'config.json');
    writeFileSync(
      config,
      JSON.stringify({
        webPort: port,
        publicBaseUrl,
        registrationEnabled: true,
        databaseUrl: poolOf(db).options.connectionString,
        llm: { enabled: false, protocol: 'responses' },
        semanticSearch: { enabled: false },
      }),
    );
    const proc = spawn(
      process.execPath,
      ['--require', resolve('contracts/support/loopback-listen.cjs'), resolve('dist/app/viewer.js')],
      {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          WEIBO_CHAT_CONFIG: config,
          NODE_EXTRA_CA_CERTS: cert,
          ...(enabled
            ? {
                OIDC_CLIENT_ID: clientId,
                OIDC_CLIENT_SECRET: clientSecret,
                OIDC_ISSUER_URI: provider.issuer,
                WEIBOGROUP_MIGRATION_MODE: 'false',
              }
            : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const exit = once(proc, 'exit');
    let log = '';
    proc.stdout.on('data', (s) => {
      log += s;
    });
    proc.stderr.on('data', (s) => {
      log += s;
    });
    try {
      const base = 'http://127.0.0.1:' + port;
      const get = (path: string, method = 'GET', cookie?: string) =>
        fetch(base + path, {
          method,
          redirect: 'manual',
          signal: AbortSignal.timeout(5000),
          headers: cookie ? { cookie } : {},
        });
      const deadline = Date.now() + 15000;
      while (!log.includes('viewer listening') && proc.exitCode === null && Date.now() < deadline)
        await delay(30);
      assert.ok(log.includes('viewer listening'), log);
      const response = await get('/api/docs/json');
      assert.equal(response.status, 200, 'built Viewer /api/docs/json');
      assert.match(response.headers.get('content-type') || '', /application\/json/);
      const doc = await response.json();
      const operations: string[] = [];
      for (const [path, methods] of Object.entries(doc.paths) as [string, Record<string, any>][])
        for (const [method, op] of Object.entries(methods))
          operations.push(
            [
              method.toUpperCase(),
              path,
              op.operationId,
              Object.keys(op.responses).join(','),
              digest(op),
            ].join(' '),
          );
      assert.deepEqual({ sha256: digest(doc), operations: operations.sort() }, docs);

      const state = await get('/api/auth/status');
      assert.equal(state.status, 200);
      const routes = [];
      for (const path of ['/auth/lazycat/login', '/auth/lazycat/callback'])
        for (const method of ['GET', 'HEAD']) {
          const r = await get(path, method);
          const redirect = r.headers.get('location');
          if (redirect) assert.equal(new URL(redirect).origin, provider.issuer);
          routes.push({
            method,
            path,
            status: r.status,
            location: redirect ? new URL(redirect).pathname : null,
            body: await r.text(),
          });
        }
      const snapshot = { status: await state.json(), routes };
      snapshots[enabled ? 'enabled' : 'disabled'] = snapshot;
      if (enabled) {
        const start = await get('/auth/lazycat/login?callback=%2Fadmin');
        assert.equal(start.status, 302, 'enabled GET /auth/lazycat/login');
        const grant = provider.issue(start.headers.get('location')!);
        const flowCookie = start.headers.getSetCookie()[0];
        assert.match(flowCookie, /^wg_oidc_flow=.+;.*HttpOnly/);
        const complete = await get(
          '/auth/lazycat/callback?' + new URLSearchParams(grant),
          'GET',
          flowCookie.split(';')[0],
        );
        assert.equal(complete.status, 302);
        assert.equal(complete.headers.get('location'), '/admin');
        const session = complete.headers.getSetCookie().find((c) => c.startsWith('wg_session='));
        assert.ok(session);
        const pool = poolOf(db);
        await pool.query('update user_sessions set last_seen_at=1');
        const me = await get('/api/auth/me', 'GET', session.split(';')[0]);
        assert.equal(me.status, 200);
        const { user } = await me.json();
        assert.equal(user.role, 'admin');
        assert.ok((await pool.query('select last_seen_at from user_sessions')).rows[0].last_seen_at > 1);
        const key = generateApiToken();
        const saved = await db.apiTokens.create({
          ownerUserId: user.id,
          name: 'normal usage',
          tokenHash: hashApiToken(key),
          prefix: apiTokenPrefix(key),
          scopes: ['api:read'],
        });
        const read = await fetch(base + '/api/v1/accounts', {
          headers: { authorization: 'Bearer ' + key },
          signal: AbortSignal.timeout(5000),
        });
        assert.equal(read.status, 200);
        await read.arrayBuffer();
        // The server records usage in onResponse, after sending the body.
        const deadline = Date.now() + 3000;
        while ((await db.apiTokens.get(user.id, saved.id))?.requestCount === 0 && Date.now() < deadline)
          await delay(10);
        assert.equal((await db.apiTokens.get(user.id, saved.id))?.requestCount, 1);
        assert.equal((await db.apiTokens.listAuditLogs(user.id, saved.id)).logs.length, 1);
        assert.deepEqual(await (await get('/api/auth/status')).json(), {
          setupRequired: false,
          registrationEnabled: true,
          lazycatSsoEnabled: true,
          lazycatLinkPending: false,
          lazycatSetupRequired: false,
        });
      }
    } finally {
      proc.kill('SIGTERM');
      try {
        assert.equal((await Promise.race([exit, delay(5000, ['timeout'], { ref: false })]))[0], 0, log);
      } finally {
        proc.kill('SIGKILL');
        await db.close();
      }
    }
  }
  assert.deepEqual(snapshots, JSON.parse(readFileSync('contracts/viewer/oidc.json', 'utf8')));
});
