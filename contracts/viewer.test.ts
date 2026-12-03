import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import swagger from '@fastify/swagger';
import swaggerUI from '@fastify/swagger-ui';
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
import * as openapi from '../src/viewer/openapi';
import { registerApiRoutes } from '../src/viewer/routes/api';
import { registerStaticRoutes } from '../src/viewer/routes/static';
import { createAssetCache } from '../src/viewer/services/asset-cache';
import { createRealtimeBroadcaster } from '../src/viewer/ws/realtime';
import { registerRealtimeRoutes } from '../src/viewer/ws/routes';

function compare(name: string, actual: unknown) {
  assert.deepEqual(actual, JSON.parse(readFileSync('contracts/viewer/' + name + '.json', 'utf8')), name);
}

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

test('replays registered HTTP routes, served Swagger document and owned archive responses', async (t) => {
  assert.ok(process.env.WEIBO_CHAT_TEST_DATABASE_URL, 'Set a dedicated PostgreSQL test URL');
  const db = await createTestDatabase();
  t.after(() => db.close());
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
  if (typeof openapi.registerViewerDocumentation === 'function') {
    await openapi.registerViewerDocumentation(app);
  } else {
    // The released 4562a698 service registered these plugins inline.
    await app.register(swagger, openapi.createOpenApiOptions());
    await app.register(swaggerUI, {
      routePrefix: '/api/docs',
      uiConfig: { docExpansion: 'list', deepLinking: true },
    });
  }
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

  const owner = await db.auth.register({
    username: 'fixture-owner',
    passwordHash: 'unused',
    registrationEnabled: true,
  });
  const foreign = await db.auth.register({
    username: 'fixture-foreign',
    passwordHash: 'unused',
    registrationEnabled: true,
  });
  const mids = ['9007199254740992', '9007199254740993'];
  for (const [user, accountId] of [
    [owner, 'own'],
    [foreign, 'other'],
  ] as const) {
    await db.accounts.upsertAccount({ ownerUserId: user.id, accountId, profileDir: '/fixture/' + accountId });
    await db.groups.upsertGroup(accountId, 'shared', 'Archive');
    for (const messageId of mids)
      await db.messages.upsertMessage({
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
  await db.apiTokens.create({
    ownerUserId: owner.id,
    name: 'contract',
    tokenHash: hashApiToken(token),
    prefix: apiTokenPrefix(token),
    scopes: ['api:read'],
  });
  await db.auth.createSession({
    userId: owner.id,
    tokenHash: hashSessionToken(session),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
  const otherSession = generateSessionToken();
  await db.auth.createSession({
    userId: foreign.id,
    tokenHash: hashSessionToken(otherSession),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
  // Reads still use the real session/token and repository ownership checks; suppress access accounting.
  db.apiTokens.recordRequest = async () => {};
  const docReply = await app.inject('/api/docs/json');
  assert.equal(docReply.statusCode, 200);
  assert.match(String(docReply.headers['content-type']), /application\/json/);
  const doc = docReply.json();
  const operations: string[] = [];
  for (const [path, methods] of Object.entries(doc.paths) as [string, Record<string, any>][]) {
    for (const [method, op] of Object.entries(methods)) {
      operations.push(
        [method.toUpperCase(), path, op.operationId, Object.keys(op.responses).join(','), digest(op)].join(
          ' ',
        ),
      );
    }
  }
  compare('openapi', { sha256: digest(doc), operations: operations.sort() });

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

  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const sockets = new Set<WebSocket>();
  const connect = async (path: string, headers: Record<string, string>) => {
    const socket = new WebSocket(address.replace('http:', 'ws:') + path, { headers });
    sockets.add(socket);
    const first = once(socket, 'message', { signal: AbortSignal.timeout(5000) });
    const [bytes] = await first;
    return { socket, ready: JSON.parse(bytes.toString()) };
  };
  const message = (socket: WebSocket) =>
    once(socket, 'message', { signal: AbortSignal.timeout(5000) }).then(([bytes]) =>
      JSON.parse(bytes.toString()),
    );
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
    const deliveries = Promise.all([message(browser.socket), message(api.socket)]);
    for (const accountId of ['other', 'own']) {
      await realtime.broadcast({ type: 'group-updated', accountId, groupId: 'shared', source: 'fixture' });
    }
    const frames = await deliveries;
    const policyClose = close(api.socket);
    api.socket.send('{}');
    const clientClose = close(browser.socket);
    browser.socket.close(1000, 'fixture');
    const browserClosed = await clientClose;
    const browserAgain = await connect(browserPath, cookie);
    const apiAgain = await connect('/api/v1/chat/ws', bearer);
    const revoked = close(browserAgain.socket);
    await db.auth.revokeSession(hashSessionToken(session));
    await realtime.broadcast({ type: 'account-status', accountId: 'own', online: false });
    compare('ws', {
      browserPath,
      tokenPath: '/api/v1/chat/ws',
      ready: [browser.ready, api.ready],
      frames,
      browserClosed,
      clientMessageClosed: await policyClose,
      reconnect: [browserAgain.ready, apiAgain.ready],
      revoked: await revoked,
    });
  } finally {
    for (const socket of sockets) socket.terminate();
  }
});
