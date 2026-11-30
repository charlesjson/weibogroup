import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import Fastify from 'fastify';
import type { AppConfig } from '../../config.js';
import { generateSessionToken, hashSessionToken, USER_SESSION_COOKIE } from '../../auth/session.js';
import { createTestDatabase } from '../../db/testing.js';
import { BOOTSTRAP_OWNER_ID } from '../../db/repo/auth.js';
import type { ViewerContext } from '../context.js';
import { registerUserSessionAuthHook } from '../user-auth.js';
import { registerCrawlerStatusRoutes } from './crawler-status.js';
import type { HistoryJobRecord } from '../../db/types.js';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

const baseConfig = {
  chatUrl: 'https://api.weibo.com/chat#/chat',
  profileDir: '.p',
  profilesRootDir: '/tmp/profiles',
  databaseUrl: '',
  captureDir: 'captures',
  pollIntervalMs: 15000,
  realtimeEnabled: false,
  realtimeConnectTimeoutMs: 30000,
  historyScrollPages: 0,
  queryCount: 20,
  webPort: 8787,
  headless: true,
  chromiumArgs: [],
  redisChannel: 'x',
  redisConnectTimeoutMs: 2000,
  governorMode: 'enforce',
  weiboRateLimit: { burst: 3, intervalMs: 2000 },
  catchupIntervalMsRange: [3000, 8000],
  timezone: 'Asia/Shanghai',
} as unknown as AppConfig;

describe('crawler status and health routes', () => {
  test('health live succeeds and ready fails when DB ping fails', async () => {
    const app = Fastify() satisfies FastifyInstance;
    registerCrawlerStatusRoutes(app, {
      db: {
        ping: async () => {
          throw new Error('down');
        },
      },
    } as unknown as ViewerContext);
    await app.ready();

    const live: LightMyRequestResponse = await app.inject({ method: 'GET', url: '/health/live' });
    assert.equal(live.statusCode, 200);
    assert.deepEqual(live.json(), { ok: true });

    const ready: LightMyRequestResponse = await app.inject({ method: 'GET', url: '/health/ready' });
    assert.equal(ready.statusCode, 503);
    assert.equal(ready.json().ok, false);

    await app.close();
  });

  test('admin crawler status is auth-gated and reports stale heartbeat as offline', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    const app = Fastify() satisfies FastifyInstance;
    const config: typeof baseConfig = { ...baseConfig };
    try {
      await db.auth.register({
        username: 'crawler-admin',
        passwordHash: 'test-only-password-hash',
        registrationEnabled: false,
      });
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'acc-status',
        configId: 'cfg-status',
        label: 'Status account',
        profileDir: '/tmp/acc-status',
      });
      await db.groups.upsertGroup('acc-status', 'grp-active', 'Active group');
      await db.groups.upsertGroup('acc-status', 'grp-failed', 'Failed group');
      await db.accounts.acquireAccountLease('cfg-status', 'collector#status', 120);
      const now: number = Math.floor(Date.now() / 1000);
      await db.heartbeats.upsertHeartbeat({
        workerKey: 'cfg-status',
        owner: 'collector#status',
        sessionStatus: 'degraded',
        breakerState: 'open',
        lastBeatAt: now - 120,
        lastPollOkAt: now - 300,
        requestsLastMin: 7,
        countersJson: { job: { ok: 1 }, command: { ok: 1 } },
      });
      const failed: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc-status', 'grp-failed', 20, 1);
      const failedClaim: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
        await db.groups.claimDueHistoryJob('acc-status', 'crawler-status-test');
      assert.equal(failedClaim?.id, failed.id);
      assert.ok(failedClaim);
      await db.groups.failHistoryJob(
        failed.id,
        'test failure',
        {},
        { owner: 'crawler-status-test', claimGeneration: failedClaim.claimGeneration },
      );
      await db.groups.enqueueHistoryJob('acc-status', 'grp-active', 20, 1);
      await db.commands.enqueueCommand({
        accountId: 'acc-status',
        groupId: 'grp-active',
        kind: 'fetch-older',
      });

      const sessionToken: string = generateSessionToken();
      await db.auth.createSession({
        userId: BOOTSTRAP_OWNER_ID,
        tokenHash: hashSessionToken(sessionToken),
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      });
      registerUserSessionAuthHook(app, db);
      registerCrawlerStatusRoutes(app, { db, config } as ViewerContext);
      await app.ready();

      const unauthenticated: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: '/api/admin/crawler/status',
      });
      assert.equal(unauthenticated.statusCode, 401);

      const authorized: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: '/api/admin/crawler/status',
        headers: { cookie: `${USER_SESSION_COOKIE}=${sessionToken}` },
      });
      assert.equal(authorized.statusCode, 200, authorized.body);
      const body = authorized.json() as {
        accounts: Array<{
          accountId: string;
          online: boolean;
          breakerState: string;
          leaseOwner: string | null;
          queueDepth: number;
          failedJobs24h: number;
          pendingCommands: number;
          requestsLastMin: number;
        }>;
      };
      const account: (typeof body.accounts)[number] | undefined = body.accounts.find(
        (row) => row.accountId === 'acc-status',
      );
      assert.ok(account);
      assert.equal(account.online, false);
      assert.equal(account.breakerState, 'open');
      assert.equal(account.leaseOwner, 'collector#status');
      assert.equal(account.queueDepth, 1);
      assert.equal(account.failedJobs24h, 1);
      assert.equal(account.pendingCommands, 1);
      assert.equal(account.requestsLastMin, 7);
    } finally {
      await app.close();
      await db.close();
    }
  });
});
