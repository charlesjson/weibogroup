import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifySwagger from '@fastify/swagger';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { createAssetCache } from '../services/asset-cache.js';
import { registerApiRoutes } from './api.js';
import type { ViewerContext } from '../context.js';
import type { AppConfig } from '../../config.js';

// Minimal config for a headless API test (no browser / redis).
const config = {
  chatUrl: 'https://api.weibo.com/chat#/chat', profileDir: '.p',
  databaseUrl: '', captureDir: 'captures', pollIntervalMs: 15000,
  realtimeEnabled: false, realtimeConnectTimeoutMs: 30000, historyScrollPages: 0,
  queryCount: 20, webPort: 8787, headless: true, chromiumArgs: [],
  redisChannel: 'x', redisConnectTimeoutMs: 2000,
} as unknown as AppConfig;

describe('viewer API + OpenAPI', () => {
  let db: ChatDatabase;
  let app: FastifyInstance;

  before(async () => {
    db = await createTestDatabase();
    app = Fastify();
    await app.register(fastifySwagger, { openapi: { info: { title: 'test', version: '1.0.0' } } });
    const context: ViewerContext = {
      app, config, db,
      assetCache: await createAssetCache(db, undefined),
      publicDir: '/tmp', websocketClients: new Set(),
    };
    await registerApiRoutes(app, context, () => {});
    await app.ready();
  });

  after(async () => {
    await app.close();
    await db.close();
  });

  test('OpenAPI spec exposes v1 and legacy routes', () => {
    const spec = app.swagger() as { paths: Record<string, unknown> };
    const paths = Object.keys(spec.paths);
    assert.ok(paths.includes('/api/v1/accounts'), 'v1 accounts documented');
    assert.ok(paths.includes('/api/v1/messages'), 'v1 messages documented');
    assert.ok(paths.some((p) => p.startsWith('/api/accounts')), 'legacy routes documented');
  });

  test('GET /api/v1/accounts returns an array envelope', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/accounts' });
    assert.equal(res.statusCode, 200);
    assert.ok(Array.isArray(res.json().accounts));
  });

  test('legacy /api/accounts alias still works', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/accounts' });
    assert.equal(res.statusCode, 200);
    assert.ok(Array.isArray(res.json().accounts));
  });

  test('GET /api/v1/messages accepts filters and returns messages array', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/messages?limit=5' });
    assert.equal(res.statusCode, 200);
    assert.ok(Array.isArray(res.json().messages));
  });

  test('GET /api/v1/messages accepts a date range', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/messages?from=2026-01-01&to=2026-01-31&senderUid=u1' });
    assert.equal(res.statusCode, 200);
    assert.ok(Array.isArray(res.json().messages));
  });

  test('GET /api/v1/analytics/export?format=json returns JSON', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/analytics/export?accountId=a&groupId=g&format=json' });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'] as string, /application\/json/);
    assert.ok(Array.isArray(JSON.parse(res.body)));
  });

  test('POST /api/v1/onboarding creates a session; GET polls it', async () => {
    const created = await app.inject({
      method: 'POST', url: '/api/v1/onboarding',
      payload: { mode: 'qr', label: 'api-test' },
    });
    assert.equal(created.statusCode, 200);
    const id = created.json().session.id as number;
    assert.ok(id > 0);

    const polled = await app.inject({ method: 'GET', url: `/api/v1/onboarding/${id}` });
    assert.equal(polled.statusCode, 200);
    assert.equal(polled.json().session.status, 'pending');

    const missing = await app.inject({ method: 'GET', url: '/api/v1/onboarding/9999999' });
    assert.equal(missing.statusCode, 404);
  });

  test('admin auth-code endpoints create, mask, and revoke binding codes', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/auth-codes',
      payload: { level: 'admin', maxUses: 1 },
    });
    assert.equal(created.statusCode, 200);
    const createdBody = created.json() as { id: number; code: string; expiresAt: number };
    assert.match(createdBody.code, /^[A-Z2-9]{8}$/);
    assert.ok(createdBody.expiresAt > Math.floor(Date.now() / 1000));

    const listed = await app.inject({ method: 'GET', url: '/api/admin/auth-codes' });
    assert.equal(listed.statusCode, 200);
    const rows = (listed.json() as { codes: Array<{ id: number; code: string }> }).codes;
    const row = rows.find((item) => item.id === createdBody.id);
    assert.ok(row);
    assert.notEqual(row.code, createdBody.code);

    const revoked = await app.inject({ method: 'DELETE', url: `/api/admin/auth-codes/${createdBody.id}` });
    assert.equal(revoked.statusCode, 200);
  });

  test('admin discord config, target and whitelist flow works through notify API', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/channels',
      payload: {
        platform: 'discord',
        label: 'Discord API test',
        botToken: 'discord-token',
        applicationId: '123456789012345678',
        defaultTarget: '222222222222222222',
      },
    });
    assert.equal(created.statusCode, 200);
    const channelId = created.json().id as number;

    const listed = await app.inject({ method: 'GET', url: '/api/admin/channels?platform=discord' });
    assert.equal(listed.statusCode, 200);
    assert.ok(listed.json().channels.some((row: { id: number; botToken: string }) => row.id === channelId && row.botToken !== 'discord-token'));

    const parsed = await app.inject({
      method: 'POST',
      url: '/api/admin/targets/parse',
      payload: { platform: 'discord', lines: ['https://discord.com/channels/111/222'] },
    });
    assert.equal(parsed.statusCode, 200);
    assert.deepEqual(parsed.json().targets, ['222']);

    const target = await app.inject({
      method: 'POST',
      url: '/api/admin/targets',
      payload: { platform: 'discord', channelConfigId: channelId, chatId: '222', source: 'manual' },
    });
    assert.equal(target.statusCode, 200);

    const grant = await app.inject({
      method: 'POST',
      url: '/api/admin/whitelist',
      payload: { platform: 'discord', channelConfigId: channelId, chatId: '222', userId: '333', level: 'owner' },
    });
    assert.equal(grant.statusCode, 200);
    const grants = await app.inject({ method: 'GET', url: `/api/admin/whitelist?platform=discord&channelId=${channelId}` });
    assert.equal(grants.statusCode, 200);
    assert.ok(grants.json().grants.some((row: { chatId: string; userId: string; level: string }) => row.chatId === '222' && row.userId === '333' && row.level === 'owner'));
  });
});
