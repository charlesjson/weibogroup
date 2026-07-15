import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import pino from 'pino';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase } from '../db/testing.js';
import { createPublisherStub, rawWeiboMessage, ScriptedWeiboGateway } from '../testing/fake-weibo.js';
import { runOneShotCollectionPass } from './collector-service.js';
import { detectHostSuspendMs, runCadencedMaintenance, runFairAcquisitionTick } from './collector-service.js';
import { AccountSessionGovernor } from './collector/governor.js';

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
    await db.accounts.upsertAccount({ accountId: 'acc-once', profileDir: '/tmp/acc-once' });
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

test('worker heartbeat maintenance writes only when the 30-second cadence is due', async () => {
  const db = await createTestDatabase();
  try {
    let nextHeartbeatAt = 30_000;
    const writeHeartbeat = async () => db.heartbeats.upsertHeartbeat({
      workerKey: 'cfg-cadence',
      owner: 'host#cadence',
      sessionStatus: 'active',
      breakerState: 'closed',
      lastBeatAt: 1_700_000_000,
    });

    nextHeartbeatAt = await runCadencedMaintenance(29_999, nextHeartbeatAt, 30_000, writeHeartbeat);
    assert.equal(await db.heartbeats.getHeartbeat('cfg-cadence'), undefined);
    assert.equal(nextHeartbeatAt, 30_000);

    nextHeartbeatAt = await runCadencedMaintenance(30_000, nextHeartbeatAt, 30_000, writeHeartbeat);
    assert.equal((await db.heartbeats.getHeartbeat('cfg-cadence'))?.lastBeatAt, 1_700_000_000);
    assert.equal(nextHeartbeatAt, 60_000);
  } finally {
    await db.close();
  }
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
