import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import fastifySwagger from '@fastify/swagger';
import { loadConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase, createTestNotificationChannel } from '../../db/testing.js';
import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import { generateApiToken, hashApiToken, apiTokenPrefix } from '../../api-token.js';
import { createAssetCache } from '../services/asset-cache.js';
import { SemanticSearchService } from '../../semantic-search/service.js';
import { createOpenApiOptions } from '../openapi.js';
import { registerApiRoutes } from './api.js';
import type { ViewerContext } from '../context.js';
import { publishedOperations, requireOperation } from '../../testing/openapi-operations.js';
import type { HistoryJobRecord } from '../../db/types.js';

const aid = 'ops-account' satisfies string,
  gid = 'ops-group' satisfies string;
describe('external collection and notification operations', () => {
  let db: ChatDatabase, app: FastifyInstance, folder: string, foreignOwner: string;
  let writeHeaders: { authorization: string },
    readHeaders: { authorization: string },
    foreignHeaders: { authorization: string };
  let firstJobId: number, retryJobId: number, channelId: number, foreignChannelId: number, now: number;
  const secret = 'PRIVATE_PROVIDER_TOKEN_AND_PAYLOAD' satisfies string;

  async function token(ownerUserId: string, write: boolean) {
    const value: string = generateApiToken();
    await db.apiTokens.create({
      ownerUserId,
      name: 'operations test',
      prefix: apiTokenPrefix(value),
      tokenHash: hashApiToken(value),
      scopes: write ? ['api:read', 'api:write'] : ['api:read'],
    });
    return { authorization: `Bearer ${value}` };
  }
  const call = (
    method: 'GET' | 'POST',
    url: string,
    payload?: object,
    headers = writeHeaders,
  ): Promise<LightMyRequestResponse> => app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  before(async () => {
    db = await createTestDatabase();
    await db.auth.register({ username: 'ops-admin', passwordHash: 'test-only', registrationEnabled: false });
    foreignOwner = (
      await db.auth.register({ username: 'ops-other', passwordHash: 'test-only', registrationEnabled: true })
    ).id;
    writeHeaders = await token(BOOTSTRAP_OWNER_ID, true);
    readHeaders = await token(BOOTSTRAP_OWNER_ID, false);
    foreignHeaders = await token(foreignOwner, true);
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: aid,
      configId: 'ops-worker',
      profileDir: '/tmp/ops-own',
      label: 'Owned account',
    });
    await db.accounts.upsertAccount({
      ownerUserId: foreignOwner,
      accountId: 'ops-foreign',
      configId: 'ops-foreign-worker',
      profileDir: '/tmp/ops-foreign',
    });
    await db.groups.upsertGroup(aid, gid, 'Owned group');
    await db.groups.upsertGroup('ops-foreign', gid, 'Foreign group');
    await db.messages.upsertMessage({
      accountId: aid,
      groupId: gid,
      messageId: '10',
      messageTime: 100,
      content: 'foo bar',
      rawJson: {},
    });
    await db.groups.createSession(aid, gid, '100', '90');
    await db.groups.createSession(aid, gid, '200', '190');
    now = await db.groups.currentEpoch();
    await db.accounts.acquireAccountLease('ops-worker', 'private-worker-lease', 120);
    await db.heartbeats.upsertHeartbeat({
      workerKey: 'ops-worker',
      owner: 'private-worker-lease',
      sessionStatus: 'active',
      breakerState: 'closed',
      lastBeatAt: now,
      countersJson: { secret },
    });
    folder = await mkdtemp('/tmp/weibogroup-operations-');
    const configFile: string = join(folder, 'config.json');
    await writeFile(
      configFile,
      JSON.stringify({ llm: { protocol: 'responses', enabled: false }, semanticSearch: { enabled: false } }),
    );
    const config: ReturnType<typeof loadConfig> = loadConfig(configFile);
    app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    await app.register(fastifySwagger, createOpenApiOptions());
    const context = {
      app,
      db,
      config,
      assetCache: await createAssetCache(db, undefined),
      semanticSearch: new SemanticSearchService(db, config.semanticSearch),
      publicDir: folder,
      exportJobsDir: folder,
      websocketClients: new Set(),
    } as ViewerContext;
    await registerApiRoutes(app, context, () => {});
    await app.ready();
  });
  after(async () => {
    await app?.close();
    await db?.close();
    if (folder) await rm(folder, { recursive: true, force: true });
  });

  test('read and write contracts are discoverable and strict', async () => {
    const operations: ReturnType<typeof publishedOperations> = publishedOperations(app);
    for (const name of [
      'listHistoryJobs',
      'getHistoryJob',
      'getActiveHistoryJob',
      'getCrawlerStatus',
      'getGroupCollectionStatus',
      'listNotificationChannels',
      'getNotificationStats',
      'listNotificationPushJobs',
    ])
      assert.equal(requireOperation(operations, name).method, 'get', name);
    for (const name of [
      'createHistoryJob',
      'createHistoryBackfill',
      'pauseHistoryJob',
      'resumeHistoryJob',
      'cancelHistoryJob',
      'retryHistoryJob',
      'requestGroupProfileSync',
    ]) {
      assert.equal(requireOperation(operations, name).method, 'post', name);
      assert.equal(requireOperation(operations, name)['x-weibogroup-capability'], 'collection', name);
    }
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/collection/status' })).statusCode, 401);
    for (const body of [
      { accountId: aid, groupId: gid, pages: 6 },
      { accountId: aid, groupId: gid, count: 100000 },
      { accountId: aid, groupId: gid, ownerUserId: foreignOwner },
      { accountId: aid, groupId: gid, from: '2026-01-01' },
    ])
      assert.equal((await call('POST', '/api/v1/history-jobs', body)).statusCode, 400);
    assert.equal(
      (await call('POST', '/api/v1/history-jobs', { accountId: aid, groupId: gid }, readHeaders)).statusCode,
      403,
    );
    assert.equal((await call('GET', '/api/v1/history-jobs?groupId=ops-group')).statusCode, 400);
    assert.equal((await call('GET', '/api/v1/history-jobs?status=imaginary')).statusCode, 400);
    assert.equal((await call('GET', '/api/v1/history-jobs/9999999999')).statusCode, 404);
  });

  test('crawl lifecycle reuses the browser queue, preserves data and redacts private fields', async () => {
    const created: Awaited<ReturnType<typeof call>> = await call('POST', '/api/v1/history-jobs', {
      accountId: aid,
      groupId: gid,
      count: 1,
      pages: 1,
    });
    assert.equal(created.statusCode, 200, created.body);
    const job: HistoryJobRecord = created.json().job;
    firstJobId = job.id;
    assert.equal(job.jobKind, 'manual');
    assert.equal(job.requestedPages, 1);
    assert.equal(
      (await call('POST', '/api/v1/history-jobs', { accountId: aid, groupId: gid, pages: 2 })).json().job.id,
      job.id,
      'create must reuse the existing task',
    );
    assert.equal(
      (await call('GET', `/api/v1/history-jobs/active?accountId=${aid}&groupId=${gid}`)).json().job.id,
      job.id,
    );
    assert.equal((await call('POST', `/api/v1/history-jobs/${job.id}/pause`)).json().job.status, 'paused');
    assert.equal((await db.groups.getHistoryJob(job.id, BOOTSTRAP_OWNER_ID))?.status, 'paused');
    assert.equal((await call('POST', `/api/v1/history-jobs/${job.id}/pause`)).statusCode, 409);
    assert.equal((await call('POST', `/api/v1/history-jobs/${job.id}/resume`)).json().job.status, 'queued');
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob(aid, 'secret-claim-owner');
    assert.equal(claimed?.id, job.id);
    await db.groups.failHistoryJob(
      job.id,
      secret,
      {},
      { owner: 'secret-claim-owner', claimGeneration: claimed!.claimGeneration },
    );
    const failed: Awaited<ReturnType<typeof call>> = await call('GET', `/api/v1/history-jobs/${job.id}`);
    assert.equal(failed.json().job.errorCode, 'HISTORY_JOB_FAILED');
    assert.ok(!failed.body.includes(secret));
    await (db as unknown as { pool: Pool }).pool.query("UPDATE history_jobs SET error='' WHERE id=$1", [
      job.id,
    ]);
    assert.equal(
      (await call('GET', `/api/v1/history-jobs/${job.id}`)).json().job.errorCode,
      'HISTORY_JOB_FAILED',
    );
    for (const key of ['payloadJson', 'leaseOwner', 'leaseExpiresAt', 'claimGeneration', 'error'])
      assert.equal(Object.hasOwn(failed.json().job, key), false, key);
    const retried: Awaited<ReturnType<typeof call>> = await call(
      'POST',
      `/api/v1/history-jobs/${job.id}/retry`,
    );
    assert.equal(retried.statusCode, 200, retried.body);
    retryJobId = retried.json().job.id;
    assert.notEqual(retryJobId, job.id);
    assert.equal(retried.json().job.retryOfJobId, job.id);
    assert.equal(
      (await call('POST', `/api/v1/history-jobs/${retryJobId}/cancel`)).json().job.status,
      'canceled',
    );
    assert.equal((await db.messages.listMessages({ accountId: aid, groupId: gid, limit: 10 })).length, 1);
  });

  test('backfill/profile refresh, task pagination and scoped group filters are explicit', async () => {
    const backfill: Awaited<ReturnType<typeof call>> = await call('POST', '/api/v1/history-jobs/backfill', {
      accountId: aid,
      groupId: gid,
    });
    assert.equal(backfill.statusCode, 200, backfill.body);
    assert.equal(backfill.json().job.durationSeconds, 1800);
    const profile: Awaited<ReturnType<typeof call>> = await call(
      'POST',
      `/api/v1/accounts/${aid}/groups/${gid}/profile-sync`,
    );
    assert.equal(profile.statusCode, 200, profile.body);
    assert.equal(profile.json().job.jobKind, 'profile-sync');
    const page: Awaited<ReturnType<typeof call>> = await call(
      'GET',
      `/api/v1/history-jobs?accountId=${aid}&groupId=${gid}&limit=1`,
    );
    assert.equal(page.json().jobs.length, 1);
    assert.equal(page.json().pagination.truncated, true);
    assert.equal(page.json().pagination.nextOffset, 1);
    const second: Awaited<ReturnType<typeof call>> = await call(
      'GET',
      `/api/v1/history-jobs?accountId=${aid}&groupId=${gid}&limit=1&offset=1`,
    );
    assert.notEqual(second.json().jobs[0].id, page.json().jobs[0].id);
    const manual: Awaited<ReturnType<typeof call>> = await call(
      'GET',
      `/api/v1/history-jobs?accountId=${aid}&jobKind=manual`,
    );
    assert.ok(manual.json().jobs.length >= 2);
    assert.ok(manual.json().jobs.every((row: { jobKind: string }) => row.jobKind === 'manual'));
    assert.equal((await call('GET', '/api/v1/history-jobs?offset=10001')).statusCode, 400);
  });

  test('crawler status pages advance in SQL and expired leases are not active', async () => {
    for (const id of ['ops-z1', 'ops-z2', 'ops-z3']) {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: id,
        configId: id,
        profileDir: `/tmp/${id}`,
      });
    }
    await db.accounts.acquireAccountLease('ops-z1', 'expired-owner', 0);
    const seen: string[] = [];
    let offset: number | null = 0;
    for (let page: number = 0; offset !== null && page < 10; page++) {
      const response: Awaited<ReturnType<typeof call>> = await call(
        'GET',
        `/api/v1/collection/status?limit=1&offset=${offset}`,
        undefined,
        readHeaders,
      );
      assert.equal(response.statusCode, 200, response.body);
      seen.push(...response.json().accounts.map((row: { accountId: string }) => row.accountId));
      offset = response.json().pagination.nextOffset;
    }
    assert.deepEqual(seen, [aid, 'ops-z1', 'ops-z2', 'ops-z3']);
    assert.equal(offset, null);
    const expired: Awaited<ReturnType<typeof call>> = await call(
      'GET',
      '/api/v1/collection/status?accountId=ops-z1',
      undefined,
      readHeaders,
    );
    assert.equal(expired.json().accounts[0].workerLeaseActive, false);
    const active: Awaited<ReturnType<typeof call>> = await call(
      'GET',
      `/api/v1/collection/status?accountId=${aid}`,
      undefined,
      readHeaders,
    );
    assert.equal(active.json().accounts[0].workerLeaseActive, true);
    const beyond: Awaited<ReturnType<typeof call>> = await call(
      'GET',
      '/api/v1/collection/status?accountId=ops-z1&offset=1',
      undefined,
      readHeaders,
    );
    assert.deepEqual(beyond.json().accounts, []);
    assert.equal(beyond.json().pagination.nextOffset, null);
    for (const id of ['ops-z1', 'ops-z2', 'ops-z3']) await db.accounts.archiveAccount(id, BOOTSTRAP_OWNER_ID);
  });

  test('all collection operations reject foreign resources without exposing worker identities', async () => {
    for (const suffix of ['', '/pause', '/resume', '/cancel', '/retry']) {
      assert.equal(
        (
          await call(
            suffix ? 'POST' : 'GET',
            `/api/v1/history-jobs/${firstJobId}${suffix}`,
            undefined,
            foreignHeaders,
          )
        ).statusCode,
        404,
      );
      if (suffix)
        assert.equal(
          (await call('POST', `/api/v1/history-jobs/${firstJobId}${suffix}`, undefined, readHeaders))
            .statusCode,
          403,
        );
    }
    for (const path of [
      `/api/v1/history-jobs?accountId=${aid}`,
      `/api/v1/history-jobs/active?accountId=${aid}&groupId=${gid}`,
      `/api/v1/accounts/${aid}/groups/${gid}/collection-status`,
      `/api/v1/collection/status?accountId=${aid}`,
    ])
      assert.equal((await call('GET', path, undefined, foreignHeaders)).statusCode, 404, path);
    for (const path of ['/api/v1/history-jobs', '/api/v1/history-jobs/backfill'])
      assert.equal(
        (await call('POST', path, { accountId: aid, groupId: gid }, foreignHeaders)).statusCode,
        404,
      );
    assert.equal(
      (await call('POST', `/api/v1/accounts/${aid}/groups/${gid}/profile-sync`, undefined, foreignHeaders))
        .statusCode,
      404,
    );
    const health: Awaited<ReturnType<typeof call>> = await call(
      'GET',
      '/api/v1/collection/status',
      undefined,
      readHeaders,
    );
    assert.equal(health.statusCode, 200, health.body);
    assert.deepEqual(
      health.json().accounts.map((a: { accountId: string }) => a.accountId),
      [aid],
    );
    assert.equal(health.json().accounts[0].online, true);
    assert.equal(health.json().accounts[0].workerLeaseActive, true);
    for (const value of ['ops-foreign', 'ops-worker', 'private-worker-lease', secret])
      assert.ok(!health.body.includes(value), value);
    const group: Awaited<ReturnType<typeof call>> = await call(
      'GET',
      `/api/v1/accounts/${aid}/groups/${gid}/collection-status`,
    );
    assert.equal(group.statusCode, 200, group.body);
    assert.equal(group.json().tracked, true);
    assert.equal(group.json().openGapCount, 1);
    assert.equal(group.json().gaps[0].targetMid, '100');
    assert.equal(group.json().newestMid, '200');
    assert.equal(group.json().oldestMid, '190');
    assert.equal(
      (await call('GET', '/api/v1/history-jobs', undefined, foreignHeaders)).json().jobs.length,
      0,
    );
  });

  test('notification health and outcomes use owned resources and fixed failure categories', async () => {
    channelId = await createTestNotificationChannel(db, 'telegram', 'operations');
    foreignChannelId = await createTestNotificationChannel(
      db,
      'telegram',
      'operations-foreign',
      foreignOwner,
    );
    await db.heartbeats.upsertHeartbeat({
      workerKey: `telegram-bot:${channelId}`,
      owner: BOOTSTRAP_OWNER_ID,
      sessionStatus: 'degraded',
      breakerState: 'open',
      lastBeatAt: now,
      countersJson: { consecutiveFailures: 2, nextRetryAt: (now + 60) * 1000, lastError: secret },
    });
    const target: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId: channelId,
      chatId: '-ops',
    });
    const rule: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      createdBy: 'test',
      platform: 'telegram',
      keywords: ['foo', 'bar'],
      destinations: [{ targetId: target.id }],
    });
    await db.rules.recordRuleHits(
      ['foo', 'bar'].map((matchedKeyword) => ({
        ruleId: rule.id,
        accountId: aid,
        groupId: gid,
        messageId: '10',
        matchedKeyword,
        messageTime: 100,
      })),
    );
    await db.alerts.insertAlertEvent({
      accountId: aid,
      groupId: gid,
      messageId: '10',
      source: 'realtime',
      payloadJson: '{}',
    });
    const [event]: Awaited<ReturnType<typeof db.alerts.claimPendingAlertEvents>> =
      await db.alerts.claimPendingAlertEvents(1);
    assert.ok(event);
    await db.rules.insertPushJobs([
      {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        alertEventId: event.id,
        platform: 'telegram',
        channelConfigId: channelId,
        ruleId: rule.id,
        targetChat: '-ops',
        ruleHitIds: [],
        alertJson: JSON.stringify({ secret }),
      },
    ]);
    const pool: Pool = (db as unknown as { pool: Pool }).pool;
    await pool.query("UPDATE push_jobs SET status='failed', attempts=2, last_error=$1 WHERE rule_id=$2", [
      `401 Unauthorized ${secret}`,
      rule.id,
    ]);
    const channels: Awaited<ReturnType<typeof call>> = await call(
      'GET',
      '/api/v1/notification-channels',
      undefined,
      readHeaders,
    );
    assert.equal(channels.statusCode, 200, channels.body);
    assert.equal(channels.json().channels.length, 1);
    assert.equal(channels.json().channels[0].id, channelId);
    assert.equal(channels.json().channels[0].pollerState, 'degraded');
    assert.equal(channels.json().channels[0].consecutiveFailures, 2);
    assert.equal(
      channels.json().channels[0].nextRetryAt,
      now + 60,
      'public retry timestamps use epoch seconds',
    );
    assert.ok(!channels.body.includes('botToken'));
    assert.ok(!channels.body.includes(secret));
    const stats: Awaited<ReturnType<typeof call>> = await call('GET', '/api/v1/notifications/stats');
    assert.equal(stats.statusCode, 200, stats.body);
    assert.equal(stats.json().totals.hitCount, 2);
    assert.equal(stats.json().totals.pushCount, 1);
    assert.equal(stats.json().totals.failedCount, 1);
    const jobs: Awaited<ReturnType<typeof call>> = await call(
      'GET',
      '/api/v1/notifications/push-jobs?status=failed',
    );
    assert.equal(jobs.statusCode, 200, jobs.body);
    assert.equal(jobs.json().jobs.length, 1);
    assert.equal(jobs.json().jobs[0].failureCategory, 'authentication');
    assert.equal(jobs.json().jobs[0].attempts, 2);
    for (const field of ['lastError', 'alertJson', 'claimToken', 'claimedAt', 'ruleHitIds'])
      assert.equal(Object.hasOwn(jobs.json().jobs[0], field), false, field);
    assert.ok(!jobs.body.includes(secret));
    assert.ok(!stats.body.includes(secret));
    const empty: Awaited<ReturnType<typeof call>> = await call(
      'GET',
      '/api/v1/notifications/stats',
      undefined,
      foreignHeaders,
    );
    assert.equal(empty.json().totals.pushCount, 0);
    assert.equal(empty.json().totals.successRate, null);
    for (const path of ['/api/v1/notifications/stats', '/api/v1/notifications/push-jobs']) {
      assert.equal((await call('GET', `${path}?channelId=${channelId}`)).statusCode, 400);
      assert.equal(
        (await call('GET', `${path}?platform=telegram&channelId=${foreignChannelId}`)).statusCode,
        404,
      );
      assert.equal((await call('GET', `${path}?from=200&to=100`)).statusCode, 400);
      assert.equal((await call('GET', `${path}?from=0&to=3000000`)).statusCode, 400);
    }
    assert.equal((await call('GET', '/api/v1/notifications/push-jobs?status=secret')).statusCode, 400);
    assert.equal((await call('GET', '/api/v1/notification-channels?includeSecrets=1')).statusCode, 400);
  });
  test('notification channel pages do not repeat earlier channels', async () => {
    const expected: number[] = [channelId];
    for (let i: number = 0; i < 3; i++)
      expected.push(await createTestNotificationChannel(db, 'telegram', `paging-${i}`));
    const seen: number[] = [];
    let offset: number | null = 0;
    for (let page: number = 0; offset !== null && page < 10; page++) {
      const response: Awaited<ReturnType<typeof call>> = await call(
        'GET',
        `/api/v1/notification-channels?platform=telegram&limit=1&offset=${offset}`,
        undefined,
        readHeaders,
      );
      assert.equal(response.statusCode, 200, response.body);
      seen.push(...response.json().channels.map((channel: { id: number }) => channel.id));
      offset = response.json().pagination.nextOffset;
    }
    assert.deepEqual(seen, expected);
    assert.equal(offset, null);
    const empty: Awaited<ReturnType<typeof call>> = await call(
      'GET',
      '/api/v1/notification-channels?platform=telegram&offset=100',
      undefined,
      readHeaders,
    );
    assert.deepEqual(empty.json().channels, []);
    assert.equal(empty.json().pagination.nextOffset, null);
  });
});
