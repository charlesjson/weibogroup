import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { ChatDatabase } from '../src/db';
import { poolOf } from '../src/testing/collector-matcher';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import websocket from '@fastify/websocket';
import Fastify, { type HTTPMethods, type InjectOptions } from 'fastify';
import { WebSocket } from 'ws';
import { ConversationAnalysisRuntime } from '../src/ai-analysis/ai-analysis-runtime';
import { AiSummaryScheduleScheduler } from '../src/ai-analysis/ai-summary-scheduler';
import { apiTokenPrefix, generateApiToken, hashApiToken } from '../src/api-token';
import { generateSessionToken, hashSessionToken } from '../src/auth/session';
import { loadConfig } from '../src/config';
import { BOOTSTRAP_OWNER_ID } from '../src/db/ownership';
import { createTestDatabase } from '../src/db/testing';
import { SemanticSearchService } from '../src/semantic-search/service';
import { registerApiRoutes } from '../src/viewer/routes/api';
import { registerStaticRoutes } from '../src/viewer/routes/static';
import { createAssetCache } from '../src/viewer/services/asset-cache';
import { createRealtimeBroadcaster } from '../src/viewer/ws/realtime';
import { registerRealtimeRoutes } from '../src/viewer/ws/routes';

function compare(name: string, actual: unknown) {
  assert.deepEqual(actual, JSON.parse(readFileSync('contracts/viewer/' + name + '.json', 'utf8')), name);
}

test('replays registered HTTP routes and complete owned WS streams through read-only connections', async (t) => {
  assert.ok(process.env.WEIBO_CHAT_TEST_DATABASE_URL, 'Set a dedicated PostgreSQL test URL');
  const writer = await createTestDatabase();
  t.after(() => writer.close());
  const admin = poolOf(writer);
  const owner = await writer.auth.register({
    username: 'fixture-owner',
    passwordHash: 'unused',
    registrationEnabled: true,
  });
  const foreign = await writer.auth.register({
    username: 'fixture-foreign',
    passwordHash: 'unused',
    registrationEnabled: true,
  });
  const mids = ['9007199254740992', '9007199254740993'];
  for (const [user, accountId] of [
    [owner, 'own'],
    [foreign, 'other'],
  ] as const) {
    await writer.accounts.upsertAccount({
      ownerUserId: user.id,
      accountId,
      profileDir: '/fixture/' + accountId,
    });
    await writer.groups.upsertGroup(accountId, 'shared', 'Archive');
    for (const messageId of mids)
      await writer.messages.upsertMessage({
        accountId,
        groupId: 'shared',
        messageId,
        messageTime: 1700000000,
        content: accountId + '-' + messageId,
        rawJson: {},
      });
  }
  const token = generateApiToken(),
    session = generateSessionToken();
  await writer.apiTokens.create({
    ownerUserId: owner.id,
    name: 'contract',
    tokenHash: hashApiToken(token),
    prefix: apiTokenPrefix(token),
    scopes: ['api:read'],
  });
  await writer.auth.createSession({
    userId: owner.id,
    tokenHash: hashSessionToken(session),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
  const otherSession = generateSessionToken();
  await writer.auth.createSession({
    userId: foreign.id,
    tokenHash: hashSessionToken(otherSession),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });

  const expiredToken = generateApiToken(),
    revokedToken = generateApiToken();
  for (const key of [expiredToken, revokedToken]) {
    const saved = await writer.apiTokens.create({
      ownerUserId: owner.id,
      name: 'inactive',
      tokenHash: hashApiToken(key),
      prefix: apiTokenPrefix(key),
      scopes: ['api:read'],
      expiresAt: key === expiredToken ? 1 : undefined,
    });
    if (key === revokedToken) await writer.apiTokens.revoke(owner.id, saved.id);
  }
  const expired = generateSessionToken();
  await writer.auth.createSession({ userId: owner.id, tokenHash: hashSessionToken(expired), expiresAt: 1 });
  const disabled = await writer.auth.register({
    username: 'disabled',
    passwordHash: 'unused',
    registrationEnabled: true,
  });
  const disabledSession = generateSessionToken();
  await writer.auth.createSession({
    userId: disabled.id,
    tokenHash: hashSessionToken(disabledSession),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
  await admin.query("update app_users set status='disabled' where id=$1", [disabled.id]);
  await admin.query('update user_sessions set last_seen_at=1');
  const dsn = new URL(admin.options.connectionString);
  dsn.searchParams.set('options', dsn.searchParams.get('options') + ' -c default_transaction_read_only=on');
  const pool = new Pool({ connectionString: dsn.toString() });
  const db = new ChatDatabase(pool);
  t.after(() => db.close());
  assert.equal((await pool.query('show transaction_read_only')).rows[0].transaction_read_only, 'on');
  await assert.rejects(pool.query('update user_sessions set last_seen_at=1 where false'), { code: '25006' });
  if (process.env.CONTRACT_RELEASED_VIEWER === '1') {
    // 4562a698 has a combined lookup/touch. Keep its actual SELECT and predicates,
    // divert only the released telemetry statement. All other SQL reaches the read-only connection.
    assert.equal(typeof db.auth.lookupSession, 'undefined');
    const query = pool.query.bind(pool);
    t.mock.method(pool, 'query', (config: { text?: string }, ...args: unknown[]) => {
      if (
        config.text ===
        'update "user_sessions" set "last_seen_at" = $1 where ("user_sessions"."token_hash" = $2 and "user_sessions"."last_seen_at" < $3)'
      )
        return query('select 1 where false');
      return Reflect.apply(query, pool, [config, ...args]);
    });
  } else {
    db.auth.resolveSession = db.auth.lookupSession.bind(db.auth);
  }
  db.apiTokens.recordRequest = async () => {};
  const accounting = async () => ({
    sessions: (
      await admin.query('select token_hash,last_seen_at,revoked_at from user_sessions order by token_hash')
    ).rows,
    tokens: (await admin.query('select * from api_tokens order by id')).rows,
    audit: (await admin.query('select * from api_token_audit_logs order by id')).rows,
  });
  const before = await accounting();
  const config = loadConfig('config.example.yaml');
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
  t.after(() => app.close());
  t.mock.method(AiSummaryScheduleScheduler.prototype, 'start', () => {});
  t.mock.method(ConversationAnalysisRuntime.prototype, 'start', () => {});
  const exportsDir = mkdtempSync(join(tmpdir(), 'viewer-exports-'));
  t.after(() => rmSync(exportsDir, { recursive: true, force: true }));
  const id = '10000000-0000-4000-8000-000000000001';
  const csv = Buffer.from('\uFEFFMID\n9007199254740993\n');
  writeFileSync(join(exportsDir, id + '.bin'), csv);
  writeFileSync(
    join(exportsDir, id + '.json'),
    JSON.stringify({
      id,
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'own',
      groupId: 'shared',
      format: 'csv',
      kind: 'messages',
      status: 'ready',
      createdAt: 1700000000000,
      finishedAt: 1700000000001,
      expiresAt: Date.now() + 600000,
      filename: '群消息.csv',
      contentType: 'text/csv; charset=utf-8',
      size: csv.length,
      errorCode: null,
    }),
  );
  const context = {
    exportJobsDir: exportsDir,
    app,
    db,
    config,
    publicDir: process.cwd() + '/public',
    websocketClients: new Set<import('ws')>(),
    assetCache: await createAssetCache(db, undefined),
    semanticSearch: new SemanticSearchService(db, config.semanticSearch),
  };
  await app.register(websocket, { options: { maxPayload: 4096 } });
  await registerStaticRoutes(app, context);
  const routes: { method: HTTPMethods; url: string; scope?: string }[] = [];
  app.addHook('onRoute', (r) => {
    for (const method of [r.method].flat())
      routes.push({ method, url: r.url, scope: r.config?.apiTokenScope });
  });
  const realtime = createRealtimeBroadcaster(context);
  await registerApiRoutes(app, context, realtime.broadcast);
  registerRealtimeRoutes(context, realtime);
  await app.ready();

  const anonymous: Record<string, string[]> = {};
  for (const { method, url, scope } of routes) {
    assert.ok(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'].includes(method));
    const response = await app.inject({
      method: method as InjectOptions['method'],
      url: url.replace(/:\w+/g, '1'),
    });
    const body = response.payload ? response.json() : null;
    const key = JSON.stringify([response.statusCode, body, response.headers['content-type'] ?? null]);
    (anonymous[key] ??= []).push([method, url, scope].filter(Boolean).join(' '));
  }
  Object.values(anonymous).forEach((entries) => entries.sort());
  compare('anonymous', anonymous);

  const cases = JSON.parse(readFileSync('contracts/viewer/requests.json', 'utf8'));
  const results = [];
  for (const { method, url, credential, payload } of cases) {
    const headers =
      credential === 'session'
        ? { cookie: 'wg_session=' + session }
        : credential === 'read'
          ? { authorization: 'Bearer ' + token }
          : credential === 'foreign'
            ? { cookie: 'wg_session=' + otherSession }
            : {};
    const r = await app.inject({ method, url, headers, payload });
    const headersOut = Object.fromEntries(
      ['content-type', 'cache-control', 'location', 'retry-after', 'content-disposition', 'content-length']
        .filter((k) => r.headers[k] !== undefined)
        .map((k) => [k, r.headers[k]]),
    );
    results.push({
      method,
      url,
      status: r.statusCode,
      headers: headersOut,
      body: r.headers['content-disposition']
        ? { base64: r.rawPayload.toString('base64') }
        : r.payload
          ? r.json()
          : null,
    });
  }
  compare('responses', results);

  for (const value of [expired, disabledSession]) {
    const denied = await app.inject({ url: '/api/ui/accounts', headers: { cookie: 'wg_session=' + value } });
    assert.equal(denied.statusCode, 401);
    assert.equal(denied.json().code, 'AUTHENTICATION_REQUIRED');
  }
  for (const [key, code] of [
    [expiredToken, 'API_TOKEN_EXPIRED'],
    [revokedToken, 'API_TOKEN_REVOKED'],
  ]) {
    const denied = await app.inject({ url: '/api/v1/accounts', headers: { authorization: 'Bearer ' + key } });
    assert.equal(denied.statusCode, 401);
    assert.equal(denied.json().code, code);
  }
  assert.deepEqual(await accounting(), before);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const sockets = new Set<WebSocket>();
  const connect = async (path: string, headers: Record<string, string>) => {
    const socket = new WebSocket(address.replace('http:', 'ws:') + path, { headers });
    sockets.add(socket);
    const frames: unknown[] = [];
    socket.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
    const first = once(socket, 'message', { signal: AbortSignal.timeout(5000) });
    const [bytes] = await first;
    return { socket, frames, ready: JSON.parse(bytes.toString()) };
  };
  // The server enqueues this ping after all awaited sends. WebSocket ordering
  // puts every application frame for this window before the marker on each peer.
  async function endWindow(clients: WebSocket[]) {
    const markers = clients.map(async (socket) => {
      const [data] = await once(socket, 'ping', { signal: AbortSignal.timeout(5000) });
      assert.equal(data.toString(), 'end-of-window');
    });
    for (const peer of context.websocketClients) peer.ping('end-of-window');
    await Promise.all(markers);
  }
  const close = (socket: WebSocket) =>
    once(socket, 'close', { signal: AbortSignal.timeout(5000) }).then(([code, reason]) => [
      code,
      reason.toString(),
    ]);
  const browserPath = '/ws?live=1&accountId=own&groupId=shared';
  const bearer = { authorization: 'Bearer ' + token };
  const cookie = { cookie: 'wg_session=' + session, origin: address };
  try {
    await assert.rejects(connect(browserPath, {}), /401/);
    await assert.rejects(connect(browserPath, { ...cookie, origin: 'https://other.invalid' }), /403/);
    await assert.rejects(connect('/api/v1/chat/ws', cookie), /401/);
    const browser = await connect(browserPath, cookie);
    const api = await connect('/api/v1/chat/ws', bearer);
    for (const [accountId, source] of [
      ['own', 'fixture'],
      ['other', 'foreign'],
      ['own', 'fixture-next'],
    ]) {
      await realtime.broadcast({ type: 'group-updated', accountId, groupId: 'shared', source });
    }
    await endWindow([browser.socket, api.socket]);
    const frames = { browser: browser.frames, token: api.frames };
    const policyClose = close(api.socket);
    api.socket.send('{}');
    const clientClose = close(browser.socket);
    browser.socket.close(1000, 'fixture');
    const browserClosed = await clientClose;
    const browserAgain = await connect(browserPath, cookie);
    const apiAgain = await connect('/api/v1/chat/ws', bearer);
    const revoked = close(browserAgain.socket);
    await endWindow([browserAgain.socket, apiAgain.socket]);
    assert.deepEqual(await accounting(), before);
    await writer.auth.revokeSession(hashSessionToken(session));
    const afterRevocation = await accounting();
    const rejected = await app.inject({
      url: '/api/ui/accounts',
      headers: { cookie: 'wg_session=' + session },
    });
    assert.equal(rejected.statusCode, 401);
    assert.equal(rejected.json().code, 'AUTHENTICATION_REQUIRED');
    await realtime.broadcast({ type: 'account-status', accountId: 'own', online: false });
    compare('ws', {
      browserPath,
      tokenPath: '/api/v1/chat/ws',
      ready: [browser.ready, api.ready],
      frames,
      browserClosed,
      clientMessageClosed: await policyClose,
      reconnect: [browserAgain.frames, apiAgain.frames],
      revoked: await revoked,
    });
    assert.deepEqual(await accounting(), afterRevocation);
  } finally {
    for (const socket of sockets) socket.terminate();
  }
});
