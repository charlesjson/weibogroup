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
import { isRecord } from '../../utils/helpers.js';

// Minimal config for a headless API test (no browser / redis).
const config = {
  chatUrl: 'https://api.weibo.com/chat#/chat', profileDir: '.p',
  databaseUrl: '', captureDir: 'captures', pollIntervalMs: 15000,
  realtimeEnabled: false, realtimeConnectTimeoutMs: 30000, historyScrollPages: 0,
  queryCount: 20, webPort: 8787, headless: true, chromiumArgs: [],
  redisChannel: 'x', redisConnectTimeoutMs: 2000,
} as unknown as AppConfig;

function jsonObject(response: { json(): unknown }): Record<string, unknown> {
  const body: unknown = response.json();
  if (!isRecord(body)) throw new Error('expected a JSON object response');
  return body;
}

function jsonRows(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) throw new Error('expected a JSON array response');
  const rows: unknown[] = value;
  if (!rows.every(isRecord)) throw new Error('expected an array of JSON objects');
  return rows;
}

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

  async function createAlertEvent(suffix: string): Promise<number> {
    const accountId = `api-acc-${suffix}`;
    const groupId = `api-grp-${suffix}`;
    const messageId = `api-msg-${suffix}`;
    await db.accounts.upsertAccount({ accountId, profileDir: `/tmp/${accountId}` });
    await db.groups.upsertGroup(accountId, groupId, `Group ${suffix}`);
    await db.messages.upsertMessage({
      accountId,
      groupId,
      messageId,
      messageTime: 100,
      senderUid: `sender-${suffix}`,
      senderName: `Sender ${suffix}`,
      content: 'apple banana',
      rawJson: {},
    });
    await db.alerts.insertAlertEvent({
      accountId,
      groupId,
      messageId,
      source: 'api-test',
      payloadJson: JSON.stringify({ content: 'apple banana', messageTime: 100 }),
    });
    const [event] = await db.alerts.claimPendingAlertEvents(1);
    assert.ok(event);
    return event.id;
  }

  async function createUnleasedRunningBackfill(accountId: string, workerKey: string, groupId: string) {
    await db.accounts.upsertAccount({ accountId, configId: workerKey, profileDir: `/tmp/${accountId}` });
    await db.groups.upsertGroup(accountId, groupId, 'Paused Job Group');
    const job = await db.groups.enqueueBackfillJob(accountId, groupId);
    const owner = `${workerKey}-owner`;
    const claimed = await db.groups.claimDueHistoryJob(accountId, owner, 120);
    assert.equal(claimed?.id, job.id);
    assert.ok(claimed);
    assert.equal(await db.groups.releaseHistoryJob(job.id, { owner, claimGeneration: claimed.claimGeneration }, {
      nextRunAt: 0,
      fetchedCount: 100,
      savedCount: 100,
      pagesDone: 5,
    }), true);
    return job;
  }

  test('OpenAPI spec exposes canonical v1 query routes', () => {
    const spec = app.swagger() as { paths: Record<string, unknown> };
    const paths = Object.keys(spec.paths);
    assert.ok(paths.includes('/api/v1/accounts'), 'v1 accounts documented');
    assert.ok(paths.includes('/api/v1/messages'), 'v1 messages documented');
    assert.ok(!paths.includes('/api/v1/crawl-status'), 'crawler status is admin-gated, not public v1');
    assert.ok(paths.includes('/api/v1/messages/timeline'), 'v1 message timeline documented');
    assert.ok(paths.includes('/api/v1/users'), 'v1 users documented');
    assert.ok(!paths.includes('/api/v1/messages/search'), 'v1 message search alias removed');
    assert.ok(!paths.includes('/api/v1/users/{senderUid}/messages'), 'v1 sender-message alias removed');
    assert.ok(!paths.includes('/api/v1/analytics/timeseries'), 'v1 analytics timeseries alias removed');
  });

  test('GET /api/v1/accounts returns an array envelope', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/accounts' });
    assert.equal(res.statusCode, 200);
    assert.ok(Array.isArray(res.json().accounts));
  });

  test('legacy public query aliases are removed', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/accounts' });
    assert.equal(res.statusCode, 404);
    const groupsRes = await app.inject({ method: 'GET', url: '/api/accounts/a/groups' });
    assert.equal(groupsRes.statusCode, 404);
    const searchRes = await app.inject({ method: 'GET', url: '/api/v1/messages/search?q=x' });
    assert.equal(searchRes.statusCode, 404);
    const timeseriesRes = await app.inject({ method: 'GET', url: '/api/v1/analytics/timeseries' });
    assert.equal(timeseriesRes.statusCode, 404);
  });

  test('GET /api/v1/messages accepts filters and returns messages array', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/messages?limit=5' });
    assert.equal(res.statusCode, 200);
    assert.ok(Array.isArray(res.json().messages));
    assert.ok('nextCursor' in res.json());
  });

  test('GET /api/v1/messages accepts a date range', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/messages?from=2026-01-01&to=2026-01-31&senderUid=u1' });
    assert.equal(res.statusCode, 200);
    assert.ok(Array.isArray(res.json().messages));
  });

  test('PATCH /api/admin/accounts/:accountId/groups/order persists group order', async () => {
    await db.accounts.upsertAccount({ accountId: 'api-acc-order', profileDir: '/tmp/api-acc-order' });
    await db.groups.upsertGroup('api-acc-order', 'g-beta', 'Beta');
    await db.groups.upsertGroup('api-acc-order', 'g-alpha', 'Alpha');
    await db.groups.upsertGroup('api-acc-order', 'g-gamma', 'Gamma');

    const saved = await app.inject({
      method: 'PATCH',
      url: '/api/admin/accounts/api-acc-order/groups/order',
      headers: { 'content-type': 'application/json' },
      payload: { groupIds: ['g-gamma', 'g-alpha', 'g-beta'] },
    });
    assert.equal(saved.statusCode, 200);

    const listed = await app.inject({ method: 'GET', url: '/api/v1/groups?accountId=api-acc-order' });
    assert.equal(listed.statusCode, 200);
    assert.deepEqual(listed.json().groups.map((group: Record<string, unknown>) => group.groupId), ['g-gamma', 'g-alpha', 'g-beta']);
  });

  test('GET /api/admin/history-jobs marks running jobs paused when their worker heartbeat is stale', async () => {
    const accountId = 'api-acc-paused-job';
    const workerKey = 'cfg-paused-job';
    const groupId = 'api-grp-paused-job';
    const job = await createUnleasedRunningBackfill(accountId, workerKey, groupId);
    const now = await db.groups.currentEpoch();
    await db.heartbeats.upsertHeartbeat({
      workerKey,
      owner: `${workerKey}-owner`,
      sessionStatus: 'active',
      breakerState: 'closed',
      lastBeatAt: now - 120,
    });

    const res = await app.inject({
      method: 'GET',
      url: `/api/admin/history-jobs?accountId=${accountId}`,
    });
    assert.equal(res.statusCode, 200);
    const row = jsonRows(jsonObject(res).jobs).find((item) => Number(item.id) === job.id);
    assert.ok(row);
    assert.equal(row.status, 'running');
    assert.equal(row.runtimeStatus, 'paused');
    assert.equal(row.workerOnline, false);
    assert.equal(typeof row.updatedAt, 'number');
  });

  test('GET /api/admin/history-jobs marks running jobs paused when their worker heartbeat is missing', async () => {
    const accountId = 'api-acc-missing-worker-job';
    const workerKey = 'cfg-missing-worker-job';
    const job = await createUnleasedRunningBackfill(accountId, workerKey, 'api-grp-missing-worker-job');

    const res = await app.inject({
      method: 'GET',
      url: `/api/admin/history-jobs?accountId=${accountId}`,
    });
    assert.equal(res.statusCode, 200);
    const row = jsonRows(jsonObject(res).jobs).find((item) => Number(item.id) === job.id);
    assert.ok(row);
    assert.equal(row.status, 'running');
    assert.equal(row.runtimeStatus, 'paused');
    assert.equal(row.workerOnline, false);
  });

  test('v1 message window and jump replace legacy message routes', async () => {
    await db.accounts.upsertAccount({ accountId: 'api-acc-window', profileDir: '/tmp/api-acc-window' });
    await db.groups.upsertGroup('api-acc-window', 'api-grp-window', 'API Window Group');
    await db.messages.upsertMessage({
      accountId: 'api-acc-window',
      groupId: 'api-grp-window',
      messageId: 'api-msg-window',
      messageTime: 1783209600,
      senderUid: 'api-user-window',
      senderName: 'API User Window',
      content: 'window message',
      rawJson: {},
    });

    const params = 'accountId=api-acc-window&groupId=api-grp-window';
    const windowRes = await app.inject({ method: 'GET', url: `/api/v1/messages/window?${params}&limit=5` });
    assert.equal(windowRes.statusCode, 200);
    assert.equal(windowRes.json().messages[0].messageId, 'api-msg-window');

    const jumpRes = await app.inject({ method: 'GET', url: `/api/v1/messages/jump?${params}&from=2026-07-05&to=2026-07-05` });
    assert.equal(jumpRes.statusCode, 200);
    assert.equal(jumpRes.json().messageId, 'api-msg-window');

    const legacyRes = await app.inject({ method: 'GET', url: `/api/messages/window?${params}&limit=5` });
    assert.equal(legacyRes.statusCode, 404);
  });

  test('v1 query helpers expose coverage, sender messages and timeline', async () => {
    await db.accounts.upsertAccount({ accountId: 'api-acc-query', profileDir: '/tmp/api-acc-query' });
    await db.groups.upsertGroup('api-acc-query', 'api-grp-query', 'API Query Group');
    await db.messages.upsertMessage({
      accountId: 'api-acc-query',
      groupId: 'api-grp-query',
      messageId: 'api-msg-query-1',
      messageTime: 1783209600,
      senderUid: 'api-sender-1',
      senderName: 'API Sender 1',
      content: 'alpha deploy question',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'api-acc-query',
      groupId: 'api-grp-query',
      messageId: 'api-msg-query-2',
      messageTime: 1783296000,
      senderUid: 'api-sender-2',
      senderName: 'API Sender 2',
      content: 'beta operations note',
      rawJson: {},
    });

    const groupsRes = await app.inject({ method: 'GET', url: '/api/v1/groups?accountId=api-acc-query' });
    assert.equal(groupsRes.statusCode, 200);
    const group = jsonRows(jsonObject(groupsRes).groups).find((row) => row.groupId === 'api-grp-query');
    assert.ok(group);
    assert.equal(group.hasOpenGap, false);
    assert.equal(group.openGapCount, 0);
    assert.equal(Number(group.messageCount), 2);
    assert.equal(Number(group.firstMessageTime), 1783209600);
    assert.equal(Number(group.lastMessageTime), 1783296000);

    const originalDateNow = Date.now;
    try {
      await db.groups.updateState('api-acc-query', 'api-grp-query', { touchLastPollAt: true });
      Date.now = () => originalDateNow() + 8 * 60 * 60 * 1000;
      const activeGroupsRes = await app.inject({ method: 'GET', url: '/api/v1/groups?accountId=api-acc-query' });
      assert.equal(activeGroupsRes.statusCode, 200);
      const activeGroup = jsonRows(jsonObject(activeGroupsRes).groups).find((row) => row.groupId === 'api-grp-query');
      assert.ok(activeGroup);
      assert.equal(activeGroup.active, true);
    } finally {
      Date.now = originalDateNow;
    }

    const senderRes = await app.inject({
      method: 'GET',
      url: '/api/v1/messages?accountId=api-acc-query&groupId=api-grp-query&senderUid=api-sender-1&limit=10',
    });
    assert.equal(senderRes.statusCode, 200);
    assert.deepEqual(senderRes.json().messages.map((message: Record<string, unknown>) => message.messageId), ['api-msg-query-1']);

    const firstPage = await app.inject({
      method: 'GET',
      url: '/api/v1/messages?accountId=api-acc-query&groupId=api-grp-query&limit=1&order=asc',
    });
    assert.equal(firstPage.statusCode, 200);
    assert.deepEqual(firstPage.json().messages.map((message: Record<string, unknown>) => message.messageId), ['api-msg-query-1']);
    assert.equal(typeof firstPage.json().nextCursor, 'string');

    const secondPage = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?accountId=api-acc-query&groupId=api-grp-query&limit=1&order=asc&cursor=${encodeURIComponent(firstPage.json().nextCursor)}`,
    });
    assert.equal(secondPage.statusCode, 200);
    assert.deepEqual(secondPage.json().messages.map((message: Record<string, unknown>) => message.messageId), ['api-msg-query-2']);
    assert.equal(secondPage.json().nextCursor, null);

    const timelineRes = await app.inject({
      method: 'GET',
      url: '/api/v1/messages/timeline?accountId=api-acc-query&groupId=api-grp-query&q=alpha&from=2026-07-05&to=2026-07-05',
    });
    assert.equal(timelineRes.statusCode, 200);
    assert.deepEqual(timelineRes.json().buckets, [{ label: '2026-07-05', count: 1 }]);

    const statusRes = await app.inject({ method: 'GET', url: '/api/v1/crawl-status' });
    assert.equal(statusRes.statusCode, 404);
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

  test('onboarding SMS resend is accepted only while awaiting a code', async () => {
    const created = await app.inject({
      method: 'POST', url: '/api/admin/onboarding',
      payload: { mode: 'sms', phone: '13800138000' },
    });
    assert.equal(created.statusCode, 200);
    const id = created.json().session.id as number;

    const tooEarly = await app.inject({ method: 'POST', url: `/api/admin/onboarding/${id}/resend-code` });
    assert.equal(tooEarly.statusCode, 409);

    await db.onboarding.update(id, { status: 'awaiting_code' });
    const resent = await app.inject({ method: 'POST', url: `/api/admin/onboarding/${id}/resend-code` });
    assert.equal(resent.statusCode, 200);
    assert.ok(resent.json().session.smsResendRequestedAt);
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

  test('state-only channel patches preserve existing labels', async () => {
    const telegram = await app.inject({
      method: 'POST',
      url: '/api/admin/channels',
      payload: { platform: 'telegram', label: 'Telegram preserved', botToken: '12345678:telegram-token' },
    });
    assert.equal(telegram.statusCode, 200);
    const telegramId = telegram.json().id as number;

    const discord = await app.inject({
      method: 'POST',
      url: '/api/admin/channels',
      payload: { platform: 'discord', label: 'Discord preserved', botToken: 'discord-token' },
    });
    assert.equal(discord.statusCode, 200);
    const discordId = discord.json().id as number;

    assert.equal((await app.inject({
      method: 'PATCH',
      url: `/api/admin/channels/telegram/${telegramId}`,
      payload: { enabled: false },
    })).statusCode, 200);
    assert.equal((await app.inject({
      method: 'PATCH',
      url: `/api/admin/channels/discord/${discordId}`,
      payload: { enabled: false },
    })).statusCode, 200);

    const telegramRows = jsonRows(jsonObject(await app.inject({
      method: 'GET',
      url: '/api/admin/channels?platform=telegram',
    })).channels);
    const discordRows = jsonRows(jsonObject(await app.inject({
      method: 'GET',
      url: '/api/admin/channels?platform=discord',
    })).channels);
    assert.equal(telegramRows.find((row) => Number(row.id) === telegramId)?.label, 'Telegram preserved');
    assert.equal(discordRows.find((row) => Number(row.id) === discordId)?.label, 'Discord preserved');
  });

  test('admin rule writes reject targets owned by another channel', async () => {
    const firstChannel = await app.inject({
      method: 'POST',
      url: '/api/admin/channels',
      payload: { platform: 'telegram', label: 'Rule channel A', botToken: '12345678:rule-a' },
    });
    const secondChannel = await app.inject({
      method: 'POST',
      url: '/api/admin/channels',
      payload: { platform: 'telegram', label: 'Rule channel B', botToken: '12345678:rule-b' },
    });
    const firstChannelId = firstChannel.json().id as number;
    const secondChannelId = secondChannel.json().id as number;

    const ownedTarget = await app.inject({
      method: 'POST',
      url: '/api/admin/targets',
      payload: { platform: 'telegram', channelConfigId: firstChannelId, chatId: '-100-rule-a' },
    });
    const foreignTarget = await app.inject({
      method: 'POST',
      url: '/api/admin/targets',
      payload: { platform: 'telegram', channelConfigId: secondChannelId, chatId: '-100-rule-b' },
    });
    const ownedTargetId = ownedTarget.json().id as number;
    const foreignTargetId = foreignTarget.json().id as number;

    const invalidCreate = await app.inject({
      method: 'POST',
      url: '/api/admin/rules',
      payload: {
        platform: 'telegram', channelConfigId: firstChannelId, targetId: foreignTargetId,
        name: 'Wrong target', keywords: ['scope'], ingestSources: ['realtime'],
      },
    });
    assert.equal(invalidCreate.statusCode, 400);

    const validCreate = await app.inject({
      method: 'POST',
      url: '/api/admin/rules',
      payload: {
        platform: 'telegram', channelConfigId: firstChannelId, targetId: ownedTargetId,
        name: 'Scoped target', keywords: ['scope'], ingestSources: ['realtime'],
      },
    });
    assert.equal(validCreate.statusCode, 200);
    const ruleId = validCreate.json().id as number;

    const invalidPatch = await app.inject({
      method: 'PATCH',
      url: `/api/admin/rules/${ruleId}`,
      payload: { targetId: foreignTargetId },
    });
    assert.equal(invalidPatch.statusCode, 400);

    const preview = await app.inject({
      method: 'POST',
      url: '/api/admin/rules/import',
      payload: {
        rows: [{
          platform: 'telegram', channelConfigId: firstChannelId, targetId: foreignTargetId,
          name: 'Imported wrong target', keywords: ['scope'], ingestSources: ['realtime'],
        }],
      },
    });
    assert.equal(preview.statusCode, 200);
    assert.equal(preview.json().results[0].ok, false);

    const apply = await app.inject({
      method: 'POST',
      url: '/api/admin/rules/import',
      payload: {
        apply: true,
        rows: [{
          platform: 'telegram', channelConfigId: firstChannelId, targetId: foreignTargetId,
          name: 'Imported wrong target', keywords: ['scope'], ingestSources: ['realtime'],
        }],
      },
    });
    assert.equal(apply.statusCode, 400);

    const [stored] = await db.rules.listRules({ platform: 'telegram', channelConfigId: firstChannelId });
    assert.equal(stored.id, ruleId);
    assert.equal(stored.targetId, ownedTargetId);
  });

  test('admin permission writes reject explicit invalid levels without changing grants', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/whitelist',
      payload: {
        platform: 'discord',
        channelConfigId: 1,
        chatId: 'permission-validation-chat',
        userId: 'permission-validation-user',
        level: 'owner',
      },
    });
    assert.equal(created.statusCode, 200);
    const grantId = created.json().id as number;

    const invalidCreate = await app.inject({
      method: 'POST',
      url: '/api/admin/whitelist',
      payload: {
        platform: 'discord',
        channelConfigId: 1,
        chatId: 'invalid-permission-chat',
        level: 'superuser',
      },
    });
    assert.equal(invalidCreate.statusCode, 400);

    const invalidPatch = await app.inject({
      method: 'PATCH',
      url: `/api/admin/whitelist/${grantId}`,
      payload: { level: 'superuser' },
    });
    assert.equal(invalidPatch.statusCode, 400);
    assert.equal((await db.whitelist.getGrant(grantId))?.level, 'owner');

    const invalidAuthCode = await app.inject({
      method: 'POST',
      url: '/api/admin/auth-codes',
      payload: { level: 'superuser' },
    });
    assert.equal(invalidAuthCode.statusCode, 400);
  });

  test('admin notification stats, whitelist overview, and import preview/apply work through notify API', async () => {
    const channel = await app.inject({
      method: 'POST',
      url: '/api/admin/channels',
      payload: {
        platform: 'telegram',
        label: 'Stats bot',
        botToken: '12345678:ABCDEF-token',
      },
    });
    assert.equal(channel.statusCode, 200);
    const channelId = channel.json().id as number;

    const target = await app.inject({
      method: 'POST',
      url: '/api/admin/targets',
      payload: { platform: 'telegram', channelConfigId: channelId, chatId: '-100777', source: 'manual' },
    });
    assert.equal(target.statusCode, 200);
    const targetId = target.json().id as number;

    const grant = await app.inject({
      method: 'POST',
      url: '/api/admin/whitelist',
      payload: { platform: 'telegram', channelConfigId: channelId, chatId: '-100777', userId: '42', level: 'owner' },
    });
    assert.equal(grant.statusCode, 200);
    const grantId = grant.json().id as number;

    const preview = await app.inject({
      method: 'POST',
      url: '/api/admin/rules/import',
      payload: {
        rows: [
          {
            platform: 'telegram',
            channelConfigId: channelId,
            chatId: '-100777',
            name: 'Imported rule',
            keywords: ['apple', 'banana'],
            matchType: 'contains',
            ingestSources: ['catchup'],
          },
        ],
      },
    });
    assert.equal(preview.statusCode, 200);
    assert.equal(preview.json().results[0].ok, true);

    const applied = await app.inject({
      method: 'POST',
      url: '/api/admin/rules/import',
      payload: {
        apply: true,
        rows: [
          {
            platform: 'telegram',
            channelConfigId: channelId,
            targetId,
            name: 'Imported rule',
            keywords: ['apple', 'banana'],
            matchType: 'contains',
            ingestSources: ['catchup'],
          },
        ],
      },
    });
    assert.equal(applied.statusCode, 200);
    assert.equal(applied.json().applied, true);

    const [rule] = await db.rules.listRules({ platform: 'telegram', channelConfigId: channelId });
    assert.ok(rule);
    assert.deepEqual(rule.ingestSources, ['catchup']);
    await db.accounts.upsertAccount({ accountId: 'api-acc-stats', profileDir: '/tmp/api-acc-stats' });
    await db.groups.upsertGroup('api-acc-stats', 'api-grp-stats', 'API Stats Group');
    await db.messages.upsertMessage({
      accountId: 'api-acc-stats',
      groupId: 'api-grp-stats',
      messageId: 'api-msg-stats',
      messageTime: 100,
      senderUid: 'api-user',
      senderName: 'API User',
      content: 'apple banana',
      rawJson: {},
    });
    await db.rules.recordRuleHits([
      {
        ruleId: rule.id,
        accountId: 'api-acc-stats',
        groupId: 'api-grp-stats',
        messageId: 'api-msg-stats',
        matchedKeyword: 'apple',
        messageTime: 100,
      },
    ]);
    const alertEventId = await createAlertEvent('stats');
    await db.rules.insertPushJobs([
      {
        alertEventId,
        platform: 'telegram',
        channelConfigId: channelId,
        ruleId: rule.id,
        targetChat: '-100777',
        ruleHitIds: [],
        alertJson: JSON.stringify({ content: 'apple banana' }),
      },
    ]);
    const [job] = await db.rules.claimPushJobs('telegram', 1);
    assert.ok(job);
    await db.rules.markPushJobDead(job.id, 'network');

    const overview = await app.inject({ method: 'GET', url: `/api/admin/stats/overview?platform=telegram&channelId=${channelId}` });
    assert.equal(overview.statusCode, 200);
    assert.equal(overview.json().totals.pushCount, 1);
    assert.equal(overview.json().totals.failedCount, 1);
    assert.equal(overview.json().channels.length, 1);
    assert.equal(overview.json().failures.length, 1);

    const byChat = await app.inject({ method: 'GET', url: `/api/admin/stats/by-chat?platform=telegram&channelId=${channelId}` });
    assert.equal(byChat.statusCode, 200);
    assert.equal(byChat.json().buckets[0].chatId, '-100777');

    const byRule = await app.inject({ method: 'GET', url: `/api/admin/stats/by-rule?platform=telegram&channelId=${channelId}` });
    assert.equal(byRule.statusCode, 200);
    assert.equal(byRule.json().buckets[0].ruleId, rule.id);

    const byKeyword = await app.inject({ method: 'GET', url: `/api/admin/stats/by-keyword?platform=telegram&channelId=${channelId}` });
    assert.equal(byKeyword.statusCode, 200);
    assert.equal(byKeyword.json().buckets[0].keyword, 'apple');

    const hits = await app.inject({ method: 'GET', url: `/api/admin/rules/${rule.id}/hits?limit=5` });
    assert.equal(hits.statusCode, 200);
    assert.equal(hits.json().hits.length, 1);

    const grantOverview = await app.inject({ method: 'GET', url: `/api/admin/whitelist/${grantId}/overview` });
    assert.equal(grantOverview.statusCode, 200);
    assert.equal(grantOverview.json().grant.chatId, '-100777');
    assert.equal(grantOverview.json().rules.length, 1);
    assert.equal(grantOverview.json().pushes.length, 1);
  });
});
