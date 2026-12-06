import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, test } from 'node:test';
import type { BrowserContext, Page } from 'playwright';
import pino from 'pino';
import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import { createTestDatabase } from '../../db/testing.js';
import { createPublisherStub } from '../../testing/fake-weibo.js';
import { AccountSessionGovernor } from './governor.js';
import { createAccountMaintenance } from './maintenance.js';
import type { LatestTriggerOptions } from './latest-scheduler.js';

let db: ChatDatabase;
const account: {
  id: string;
  configId: string;
  ownerUserId: string;
  label: string;
  profileDir: string;
  enabled: boolean;
} = {
  id: 'maintenance',
  configId: 'maintenance',
  ownerUserId: BOOTSTRAP_OWNER_ID,
  label: 'Maintenance',
  profileDir: '/tmp/maintenance',
  enabled: true,
};
beforeEach(async () => {
  db = await createTestDatabase();
  await db.accounts.upsertAccount({
    ownerUserId: BOOTSTRAP_OWNER_ID,
    accountId: account.id,
    profileDir: account.profileDir,
  });
});
afterEach(async () => {
  await db.close();
});

function fixture(
  triggerAll: (reason: string, options?: LatestTriggerOptions) => Promise<void>,
  governor = new AccountSessionGovernor({ mode: 'observe' }),
  verify = async () => ({}),
) {
  return createAccountMaintenance({
    db,
    account,
    config: { pollIntervalMs: 15_000, contactSyncIntervalMs: 1_000_000_000 } as AppConfig,
    verify,
    page: { evaluate: async () => ({ contacts: [] }) } as unknown as Page,
    scheduler: {
      triggerAll,
      refreshGroups: async () => {},
      trigger: async () => {},
      has: () => false,
      groups: () => [],
    },
    governor,
    publisher: createPublisherStub(),
    log: pino({ level: 'silent' }),
  });
}

test('maintenance advances heartbeat freshness only after a successful sweep', async (t) => {
  let now: number = 0;
  t.mock.method(performance, 'now', () => now);
  let fail: boolean = true;
  let calls: number = 0;
  const maintenance: ReturnType<typeof fixture> = fixture(async () => {
    calls++;
    if (fail) throw new Error('partial sweep');
  });
  now = 15_000;
  await maintenance.runPass();
  assert.equal(maintenance.lastSuccessfulPollAt(), undefined);
  fail = false;
  now = 30_000;
  await maintenance.runPass();
  const successful: number | undefined = maintenance.lastSuccessfulPollAt();
  assert.equal(typeof successful, 'number');
  fail = true;
  now = 45_000;
  await maintenance.runPass();
  assert.equal(maintenance.lastSuccessfulPollAt(), successful);
  assert.equal(calls, 3);
});

test('maintenance retains suspend recovery across a failed pass and clears it after success', async (t) => {
  let mono: number = 0,
    wall: number = 1_000_000;
  t.mock.method(performance, 'now', () => mono);
  t.mock.method(Date, 'now', () => wall);
  let fail: boolean = true;
  const calls: Array<{ reason: string; capture?: boolean }> = [];
  const maintenance: ReturnType<typeof fixture> = fixture(async (reason, options) => {
    calls.push({ reason, capture: options?.captureSession });
    if (fail) throw new Error('recovery failed');
  });
  mono += 1_000;
  wall += 600_000;
  await maintenance.runPass();
  assert.equal(maintenance.lastSuccessfulPollAt(), undefined);
  fail = false;
  mono += 1_000;
  wall += 1_000;
  await maintenance.runPass();
  await maintenance.runPass();
  assert.deepEqual(calls, Array(2).fill({ reason: 'resume-recovery', capture: true }));
  assert.equal(typeof maintenance.lastSuccessfulPollAt(), 'number');
});

test('a healthy twenty-minute identity check keeps normal pacing', async (t) => {
  let now = 0,
    checks = 0;
  t.mock.method(performance, 'now', () => now);
  const governor = new AccountSessionGovernor({ mode: 'enforce' });
  governor.setSessionStatus('active');
  const maintenance = fixture(
    async () => {},
    governor,
    async () => {
      checks++;
      return {};
    },
  );
  now = 20 * 60_000 + 1;
  await maintenance.runPass();
  assert.equal(checks, 1);
  assert.equal(governor.sessionStatus, 'active');
  assert.equal(governor.breakerState, 'closed');
  assert.equal(governor.queuePacingMultiplier(), 1);
});

test('maintenance runs periodic HTTP refresh, malformed probe recovery, and on-anomaly poll skipping', async (t) => {
  let now = 0;
  let clockMs = 1_000_000;
  t.mock.method(performance, 'now', () => now);
  const clock = {
    now: () => clockMs,
    sleep: async (ms: number) => {
      clockMs += ms;
    },
  };
  const refreshModes: string[] = [];
  const pollReasons: string[] = [];
  let healthy = true;
  let verifyAttempts = 0;

  const governor = new AccountSessionGovernor({
    mode: 'enforce',
    cooldownBaseMs: 1000,
    cooldownMaxMs: 5000,
    jitterRatio: 0,
    clock,
  });
  governor.setSessionStatus('active');

  const maintenance = createAccountMaintenance({
    db,
    account,
    config: { pollIntervalMs: 15_000, contactSyncIntervalMs: 1_000_000_000 } as AppConfig,
    verify: async () => {
      verifyAttempts++;
      if (verifyAttempts === 1) {
        throw new (await import('../../weibo/api.js')).WeiboApiError('malformed profile', 'malformed');
      }
      return { profile: { id: '8014516591' } };
    },
    refreshSession: async (mode) => {
      refreshModes.push(mode);
      return {
        primary: { profile: { id: '8014516591' } },
        refreshed: true,
        mode,
        browsedPosts: mode === 'periodic' ? 2 : 0,
        cookieDiff: { changed: ['WBPSESS@weibo.com'] },
      };
    },
    isRealtimeHealthy: () => healthy,
    fallbackPollMode: 'on-anomaly',
    page: { evaluate: async () => ({ contacts: [] }) } as unknown as Page,
    scheduler: {
      triggerAll: async (reason) => {
        pollReasons.push(reason);
      },
      refreshGroups: async () => {},
      trigger: async () => {},
      has: () => false,
      groups: () => [],
    },
    governor,
    publisher: createPublisherStub(),
    log: pino({ level: 'silent' }),
  });

  // Healthy realtime skips fallback-timer in on-anomaly mode.
  now = 15_000;
  await maintenance.runPass();
  assert.deepEqual(pollReasons, []);

  // Unhealthy realtime triggers fallback-timer poll.
  healthy = false;
  now = 30_000;
  await maintenance.runPass();
  assert.deepEqual(pollReasons, ['fallback-timer']);

  // 20-minute timer triggers background periodic HTTP refresh.
  now = 20 * 60_000 + 1;
  await maintenance.runPass();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(refreshModes, ['periodic']);

  // Trip probe on malformed -> recovery refresh recovers governor cleanly.
  governor.recordOutcome('job', 'auth');
  clockMs += 2000;
  now += 2000;
  await maintenance.runPass();
  await maintenance.stop();
  assert.deepEqual(refreshModes, ['periodic', 'recovery']);
  assert.equal(governor.sessionStatus, 'active');
  assert.equal(governor.breakerState, 'closed');
});
