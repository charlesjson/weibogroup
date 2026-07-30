import { BOOTSTRAP_OWNER_ID } from '../db/ownership.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import pino from 'pino';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase } from '../db/testing.js';
import { createPublisherStub, rawWeiboMessage, ScriptedWeiboGateway } from '../testing/fake-weibo.js';
import { runOneShotCollectionPass } from './collector-service.js';
import {
  detectHostSuspendMs,
  runFairAcquisitionTick,
  runIndependentWatchdog,
} from './collector-service.js';
import { AccountSessionGovernor } from './collector/governor.js';
import { shouldCaptureAcquisitionOutage } from './collector/latest-scheduler.js';

const log = pino({ level: 'silent' });
const fidQueue = { enqueue() {}, async drain() {} };
const config = {
  historyScrollPages: 1,
  queryCount: 20,
} as const;

describe('collector --once regression', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID, accountId: 'acc-once', profileDir: '/tmp/acc-once' });
    await db.groups.upsertGroup('acc-once', 'group-once', 'Once Group');
  });

  afterEach(async () => {
    await db.close();
  });

  test('one-shot collection queues deferred startup work and performs one latest poll', async () => {
    const gateway = new ScriptedWeiboGateway([
      { messages: [rawWeiboMessage('300', 3000), rawWeiboMessage('250', 2500)] },
      { messages: [rawWeiboMessage('350', 3500), rawWeiboMessage('300', 3000)] },
    ]);
    const publisher = createPublisherStub();

    await runOneShotCollectionPass({
      db,
      gateway,
      config: config as never,
      publisher,
      groups: [{ accountId: 'acc-once', id: 'group-once', name: 'Once Group' }],
      fidQueue: fidQueue as never,
      log: log.child({ test: 'once' }) as never,
    });

    assert.deepEqual(
      gateway.requests.map((request) => request.maxMid),
      ['0', '0'],
    );
    const state = await db.groups.getState('acc-once', 'group-once');
    assert.equal(state.oldestMid, '250');
    assert.ok(state.lastPollAt);
    assert.equal(await db.messages.newestMessageId('acc-once', 'group-once'), '350');
    const initial = await db.groups.getActiveHistoryJobForKind('acc-once', 'group-once', 'initial-backfill');
    assert.equal(initial?.requestedPages, 1);
    assert.equal(initial?.cursorMid, '250');
    const profile = await db.groups.getActiveHistoryJobForKind('acc-once', 'group-once', 'profile-sync');
    assert.equal(profile?.status, 'queued');
    assert.equal(profile?.intervalSeconds, 24 * 60 * 60);
  });
});

test('fair acquisition tick pauses commands/jobs at needs-login and resumes after probe success', async () => {
  const governor = new AccountSessionGovernor({ mode: 'enforce', cooldownBaseMs: 1, cooldownMaxMs: 1 });
  governor.recordOutcome('job', 'auth');
  governor.recordConfirmedAuthFailure();
  let commandCalls = 0;
  let historyCalls = 0;
  const callbacks = {
    runCanceling: async () => 'idle' as const,
    runCommand: async () => {
      commandCalls += 1;
      return 'processed' as const;
    },
    runHistory: async () => {
      historyCalls += 1;
      return 'processed' as const;
    },
  };

  assert.equal(await runFairAcquisitionTick(governor, callbacks), 'idle');
  assert.equal(commandCalls, 0);
  assert.equal(historyCalls, 0);

  await new Promise((resolve) => setTimeout(resolve, 2));
  await governor.executeProbe(async () => undefined);
  assert.equal(await runFairAcquisitionTick(governor, callbacks), 'processed');
  assert.equal(commandCalls, 1);
  assert.equal(historyCalls, 0);
});

test('fair acquisition tick seals cancellations before commands', async () => {
  const governor = new AccountSessionGovernor({ mode: 'enforce' });
  let commandCalls = 0;

  assert.equal(await runFairAcquisitionTick(governor, {
    runCanceling: async () => 'processed',
    runCommand: async () => {
      commandCalls += 1;
      return 'processed';
    },
    runHistory: async () => 'processed',
  }), 'processed');
  assert.equal(commandCalls, 0);
});

test('host suspend detection separates wall-clock sleep from event-loop delay', () => {
  const before = { wallMs: 1_000_000, monotonicMs: 50_000 };

  assert.equal(detectHostSuspendMs(before, {
    wallMs: 1_030_000,
    monotonicMs: 80_000,
  }, 120_000), undefined, 'equal wall/monotonic delay is not a suspend');

  assert.equal(detectHostSuspendMs(before, {
    wallMs: 1_000_000 + (9 * 60 * 60 * 1000),
    monotonicMs: 65_000,
  }, 120_000), (9 * 60 * 60 * 1000) - 15_000);
});

test('watchdog maintenance keeps running while an acquisition quantum is blocked', async () => {
  let releaseAcquisition!: () => void;
  let acquisitionFinished = false;
  const acquisition = new Promise<void>((resolve) => { releaseAcquisition = resolve; })
    .then(() => { acquisitionFinished = true; });
  let passes = 0;
  let stop = false;

  await runIndependentWatchdog({
    intervalMs: 30_000,
    shouldStop: () => stop,
    runPass: async () => {
      passes += 1;
      if (passes === 3) stop = true;
    },
    // Deterministic virtual cadence: acquisition remains unresolved while three
    // heartbeat/lease passes get their own turns.
    sleep: async () => undefined,
  });

  assert.equal(passes, 3);
  assert.equal(acquisitionFinished, false);
  releaseAcquisition();
  await acquisition;
});

test('long live-poll outages request a recovery session boundary', () => {
  assert.equal(shouldCaptureAcquisitionOutage(1_000, 10_999, 10_000), false);
  assert.equal(shouldCaptureAcquisitionOutage(1_000, 11_000, 10_000), true);
});
