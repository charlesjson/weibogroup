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
    const app = Fastify();
    registerCrawlerStatusRoutes(app, {
      db: {
        ping: async () => {
          throw new Error('down');
        },
      },
    } as unknown as ViewerContext);
    await app.ready();

    const live = await app.inject({ method: 'GET', url: '/health/live' });
    assert.equal(live.statusCode, 200);
    assert.deepEqual(live.json(), { ok: true });

    const ready = await app.inject({ method: 'GET', url: '/health/ready' });
    assert.equal(ready.statusCode, 503);
    assert.equal(ready.json().ok, false);

    await app.close();
  });

  test('admin crawler status is auth-gated and reports stale heartbeat as offline', async () => {
    const db = await createTestDatabase();
    const app = Fastify();
    const config = { ...baseConfig };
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
      const now = Math.floor(Date.now() / 1000);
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
      const failed = await db.groups.enqueueHistoryJob('acc-status', 'grp-failed', 20, 1);
      const failedClaim = await db.groups.claimDueHistoryJob('acc-status', 'crawler-status-test');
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

      const sessionToken = generateSessionToken();
      await db.auth.createSession({
        userId: BOOTSTRAP_OWNER_ID,
        tokenHash: hashSessionToken(sessionToken),
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      });
      registerUserSessionAuthHook(app, db);
      registerCrawlerStatusRoutes(app, { db, config } as ViewerContext);
      await app.ready();

      const unauthenticated = await app.inject({ method: 'GET', url: '/api/admin/crawler/status' });
      assert.equal(unauthenticated.statusCode, 401);

      const authorized = await app.inject({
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
      const account = body.accounts.find((row) => row.accountId === 'acc-status');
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
