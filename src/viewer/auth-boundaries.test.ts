import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import fastifySwagger from '@fastify/swagger';
import type { AppConfig } from '../config.js';
import { apiTokenPrefix, generateApiToken, hashApiToken } from '../api-token.js';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase } from '../db/testing.js';
import { SemanticSearchService } from '../semantic-search/service.js';
import { createAssetCache } from './services/asset-cache.js';
import type { ViewerContext } from './context.js';
import { createOpenApiOptions } from './openapi.js';
import { registerApiRoutes } from './routes/api.js';
import { generateSessionToken, hashSessionToken, USER_SESSION_COOKIE } from '../auth/session.js';
import { BOOTSTRAP_OWNER_ID } from '../db/repo/auth.js';

const config = {
  chatUrl: 'https://api.weibo.com/chat#/chat',
  profileDir: '.p',
  profilesRootDir: '/tmp',
  databaseUrl: '',
  captureDir: 'captures',
  pollIntervalMs: 15000,
  publicBaseUrl: 'http://localhost:8787/',
  contactSyncIntervalMs: 900000,
  timezone: 'Asia/Shanghai',
  realtimeEnabled: false,
  realtimeConnectTimeoutMs: 30000,
  historyScrollPages: 0,
  queryCount: 20,
  webPort: 8787,
  headless: true,
  chromiumArgs: [],
  redisChannel: 'x',
  redisConnectTimeoutMs: 2000,
  registrationEnabled: false,
  semanticSearch: {
    enabled: false,
    baseUrl: 'https://api.openai.com/v1',
    model: 'text-embedding-3-small',
    dimensions: 1536,
    batchSize: 64,
    pollIntervalMs: 5000,
    reconcileLimit: 1000,
    candidateLimit: 200,
    requestTimeoutMs: 30000,
    maxInputCharacters: 6000,
    lexicalWeight: 0.45,
    semanticWeight: 0.55,
  },
  llm: {
    enabled: false,
    provider: 'openai',
    protocol: 'responses',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    maxMessages: 2000,
    maxInputCharacters: 120000,
    maxOutputTokens: 3000,
    requestsPerWindow: 10,
    rateLimitWindowSeconds: 60,
    maxConcurrentRequests: 2,
    requestTimeoutMs: 60_000,
    maxResponseBytes: 2 * 1024 * 1024,
    maxQueuedJobsPerUser: 8,
  },
  governorMode: 'enforce',
  weiboRateLimit: { burst: 3, intervalMs: 2000 },
  catchupIntervalMsRange: [3000, 8000],
} as AppConfig;

describe('external AI and browser UI auth boundaries', () => {
  let app: FastifyInstance;
  let db: ChatDatabase;
  let apiToken: string;
  let apiTokenId: number;
  let sessionCookie: string;

  before(async () => {
    db = await createTestDatabase();
    await db.auth.register({
      username: 'boundary-admin',
      passwordHash: 'test-only-password-hash',
      registrationEnabled: false,
    });
    apiToken = generateApiToken();
    const apiTokenRecord: Awaited<ReturnType<typeof db.apiTokens.create>> = await db.apiTokens.create({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      name: 'Boundary read token',
      tokenHash: hashApiToken(apiToken),
      prefix: apiTokenPrefix(apiToken),
      scopes: ['api:read'],
    });
    apiTokenId = apiTokenRecord.id;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'boundary-account',
      profileDir: '/tmp/boundary-account',
    });
    await db.groups.upsertGroup('boundary-account', 'boundary-group', 'Boundary Group');

    app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    await app.register(fastifySwagger, createOpenApiOptions());
    const context: ViewerContext = {
      app,
      config,
      db,
      assetCache: await createAssetCache(db, undefined),
      semanticSearch: new SemanticSearchService(db, config.semanticSearch),
      publicDir: '/tmp',
      websocketClients: new Set(),
    };
    await registerApiRoutes(app, context, () => undefined);
    app.get('/ws', async () => ({ ok: true }));
    await app.ready();
    const sessionToken: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(sessionToken),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    sessionCookie = `${USER_SESSION_COOKIE}=${sessionToken}`;
  });

  after(async () => {
    await app.close();
    await db.close();
  });

  test('requires Bearer credentials on v1 and accepts an API read token', async () => {
    const anonymous: LightMyRequestResponse = await app.inject({ method: 'GET', url: '/api/v1/accounts' });
    assert.equal(anonymous.statusCode, 401);
    assert.equal(anonymous.json().code, 'API_TOKEN_REQUIRED');

    const authorized: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/accounts',
      headers: { authorization: `Bearer ${apiToken}` },
    });
    assert.equal(authorized.statusCode, 200);
  });

  test('requires a registered-user browser session on ui routes', async () => {
    const auditBefore: Awaited<ReturnType<typeof db.apiTokens.get>> = await db.apiTokens.get(
      BOOTSTRAP_OWNER_ID,
      apiTokenId,
    );
    const anonymous: LightMyRequestResponse = await app.inject({ method: 'GET', url: '/api/ui/accounts' });
    assert.equal(anonymous.statusCode, 401);
    assert.equal(anonymous.json().code, 'AUTHENTICATION_REQUIRED');

    const authorized: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/ui/accounts',
      headers: { cookie: sessionCookie },
    });
    assert.equal(authorized.statusCode, 200);

    const anonymousWs: LightMyRequestResponse = await app.inject({ method: 'GET', url: '/ws' });
    assert.equal(anonymousWs.statusCode, 401);
    assert.equal(anonymousWs.json().code, 'AUTHENTICATION_REQUIRED');

    const authorizedWs: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/ws',
      headers: { cookie: sessionCookie, origin: 'http://localhost' },
    });
    assert.equal(authorizedWs.statusCode, 200);
    const rejectedWs: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/ws',
      headers: { cookie: sessionCookie, origin: 'https://attacker.invalid' },
    });
    assert.equal(rejectedWs.statusCode, 403);
    assert.equal(rejectedWs.json().code, 'WEBSOCKET_ORIGIN_REJECTED');
    const auditAfter: Awaited<ReturnType<typeof db.apiTokens.get>> = await db.apiTokens.get(
      BOOTSTRAP_OWNER_ID,
      apiTokenId,
    );
    assert.equal(auditAfter?.requestCount, auditBefore?.requestCount);
  });

  test('protects the AI context route with the same browser session boundary', async () => {
    const payload: Record<string, string> = {
      accountId: 'boundary-account',
      groupId: 'boundary-group',
      from: '2026-07-01',
      to: '2026-07-01',
    };
    const anonymous: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/context',
      payload,
    });
    assert.equal(anonymous.statusCode, 401);
    const authorized: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/context',
      headers: { cookie: sessionCookie },
      payload,
    });
    assert.equal(authorized.statusCode, 200);
    assert.equal(authorized.json().enabled, false);
  });

  test('keeps browser routes out of the AI OpenAPI document', () => {
    const spec = app.swagger() as { paths: Record<string, unknown> };
    assert.equal(
      Object.keys(spec.paths).some((path) => path.startsWith('/api/ui/')),
      false,
    );
    assert.ok(spec.paths['/api/v1/accounts']);
    // Message send is exposed to external AI clients (browser-only is gone).
    assert.ok(spec.paths['/api/v1/accounts/{accountId}/groups/{groupId}/messages']);
    assert.equal(app.hasRoute({ method: 'POST', url: '/api/v1/onboarding' }), false);
    assert.equal(app.hasRoute({ method: 'GET', url: '/api/v1/analytics/export' }), false);
  });

  test('moves bounded UI history and admin job controls off the legacy namespace', async () => {
    for (const request of [
      { method: 'GET' as const, url: '/api/history/jobs/active?accountId=a&groupId=g' },
      { method: 'GET' as const, url: '/api/history/jobs/1' },
      { method: 'POST' as const, url: '/api/history/jobs' },
      { method: 'POST' as const, url: '/api/history/jobs/backfill' },
      { method: 'POST' as const, url: '/api/history/jobs/1/cancel' },
      { method: 'POST' as const, url: '/api/history/jobs/1/pause' },
      { method: 'POST' as const, url: '/api/history/jobs/1/resume' },
      { method: 'POST' as const, url: '/api/history/jobs/1/retry' },
    ]) {
      const legacy: LightMyRequestResponse = await app.inject(request);
      assert.equal(legacy.statusCode, 404, `${request.method} ${request.url}`);
    }

    const uiHistory: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/history/jobs',
      headers: { cookie: sessionCookie },
      payload: { accountId: 'boundary-account', groupId: 'boundary-group' },
    });
    assert.equal(uiHistory.statusCode, 200);

    const anonymousAdmin: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/history/jobs/backfill',
      payload: { accountId: 'boundary-account', groupId: 'boundary-group' },
    });
    assert.equal(anonymousAdmin.statusCode, 401);
  });

  test('moves the media proxy behind the ui session boundary', async () => {
    const legacy: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/assets/proxy?accountId=a&url=https%3A%2F%2Fexample.com%2Fx',
    });
    assert.equal(legacy.statusCode, 404);

    const anonymous: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/ui/assets/proxy?accountId=a&url=https%3A%2F%2Fexample.com%2Fx',
    });
    assert.equal(anonymous.statusCode, 401);
  });
});
