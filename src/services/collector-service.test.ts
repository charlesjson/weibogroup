import { BOOTSTRAP_OWNER_ID } from '../db/ownership.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import pino from 'pino';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase } from '../db/testing.js';
import { createPublisherStub, rawWeiboMessage, ScriptedWeiboGateway } from '../testing/fake-weibo.js';
import { WeiboApiError } from '../weibo/api.js';
import { recoverSessionAfterProbeFailure, runOneShotCollectionPass } from './collector-service.js';
import {
  detectHostSuspendMs,
  runFairAcquisitionTick,
  runIndependentWatchdog,
} from './collector-service.js';
import { AccountSessionGovernor } from './collector/governor.js';
import { shouldCaptureAcquisitionOutage } from './collector/latest-scheduler.js';

class RecoveryClock {
  current = 0;

  now(): number {
    return this.current;
  }

  async sleep(ms: number): Promise<void> {
    this.current += ms;
  }

  advance(ms: number): void {
    this.current += ms;
  }
}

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

test('malformed probe refreshes startup session, validates profile, and closes governor', async () => {
  const clock = new RecoveryClock();
  const governor = new AccountSessionGovernor({ mode: 'enforce', cooldownBaseMs: 10, cooldownMaxMs: 100, jitterRatio: 0, clock });
  governor.recordOutcome('job', 'auth');
  clock.advance(10);

  const probeError = new WeiboApiError('primary info response was malformed', 'malformed');
  await assert.rejects(governor.executeProbe(async () => { throw probeError; }), WeiboApiError);
  assert.equal(governor.sessionStatus, 'degraded');
  assert.equal(governor.breakerState, 'half-open');

  const calls: string[] = [];
  const recovered = await recoverSessionAfterProbeFailure(governor, probeError, {
    refreshSession: async () => {
      calls.push('refresh');
      assert.equal(governor.breakerState, 'open', 'refresh starts while governor is paused');
    },
    syncCookies: async () => { calls.push('cookies'); },
    queryPrimaryInfo: async () => {
      calls.push('profile');
      return { profile: { id: '8014516591' } };
    },
  });

  assert.equal(recovered, true);
  assert.deepEqual(calls, ['refresh', 'cookies', 'profile']);
  assert.equal(governor.sessionStatus, 'active');
  assert.equal(governor.breakerState, 'closed');
  assert.equal(governor.snapshot().metrics.breakerTrips, 1, 'historical trip remains observable after recovery');
});

test('failed refresh, cookie sync, or profile validation keeps governor degraded/open and applies cooldown', async () => {
  for (const failure of ['refresh', 'cookies', 'profile'] as const) {
    const clock = new RecoveryClock();
    const governor = new AccountSessionGovernor({ mode: 'enforce', cooldownBaseMs: 10, cooldownMaxMs: 100, jitterRatio: 0, clock });
    governor.recordOutcome('job', 'auth');
    clock.advance(10);
    const probeError = new WeiboApiError('primary info response was malformed', 'malformed');
    await assert.rejects(governor.executeProbe(async () => { throw probeError; }), WeiboApiError);

    const calls: string[] = [];
    const recovered = await recoverSessionAfterProbeFailure(governor, probeError, {
      refreshSession: async () => {
        calls.push('refresh');
        if (failure === 'refresh') throw new Error('navigation failed');
      },
      syncCookies: async () => {
        calls.push('cookies');
        if (failure === 'cookies') throw new Error('cookie sync failed');
      },
      queryPrimaryInfo: async () => {
        calls.push('profile');
        if (failure === 'profile') return { result: true };
        return { profile: { id: 'unused' } };
      },
    });

    assert.equal(recovered, false);
    assert.equal(governor.sessionStatus, 'degraded');
    assert.equal(governor.breakerState, 'open');
    assert.equal(governor.shouldProbe(), false, 'failed recovery waits for a new breaker cooldown');
    assert.ok(governor.remainingCooldownMs() > 0, 'failed recovery retains a cooldown');
    assert.deepEqual(
      calls,
      failure === 'refresh'
        ? ['refresh']
        : failure === 'cookies'
          ? ['refresh', 'cookies']
          : ['refresh', 'cookies', 'profile'],
    );
  }
});

test('explicit auth/risk probe failures never trigger login refresh recovery', async () => {
  for (const code of ['auth', 'risk-control'] as const) {
    const clock = new RecoveryClock();
    const governor = new AccountSessionGovernor({ mode: 'enforce', cooldownBaseMs: 10, cooldownMaxMs: 100, jitterRatio: 0, clock });
    governor.recordOutcome('job', code === 'auth' ? 'auth' : 'risk');
    clock.advance(10);
    const probeError = new WeiboApiError(`primary info ${code}`, code);
    await assert.rejects(governor.executeProbe(async () => { throw probeError; }), WeiboApiError);
    const calls: string[] = [];

    const recovered = await recoverSessionAfterProbeFailure(governor, probeError, {
      refreshSession: async () => { calls.push('refresh'); },
      syncCookies: async () => { calls.push('cookies'); },
      queryPrimaryInfo: async () => {
        calls.push('profile');
        return { profile: { id: 'never-used' } };
      },
    });

    assert.equal(recovered, false);
    assert.deepEqual(calls, []);
    assert.notEqual(governor.sessionStatus, 'active');
    assert.equal(governor.breakerState, 'open');
  }
});

test('runtime recovery helper performs no actions outside the enforce half-open boundary', async () => {
  const probeError = new WeiboApiError('primary info response was malformed', 'malformed');
  const cases = [
    (() => {
      const clock = new RecoveryClock();
      const governor = new AccountSessionGovernor({ mode: 'enforce', cooldownBaseMs: 10, clock });
      governor.recordOutcome('job', 'auth');
      return governor;
    })(),
    (() => {
      const clock = new RecoveryClock();
      const governor = new AccountSessionGovernor({ mode: 'observe', cooldownBaseMs: 10, clock });
      governor.recordProbeSuccess();
      return governor;
    })(),
  ];

  for (const governor of cases) {
    const calls: string[] = [];
    const recovered = await recoverSessionAfterProbeFailure(governor, probeError, {
      refreshSession: async () => { calls.push('refresh'); },
      syncCookies: async () => { calls.push('cookies'); },
      queryPrimaryInfo: async () => {
        calls.push('profile');
        return { profile: { id: 'never-used' } };
      },
    });

    assert.equal(recovered, false);
    assert.deepEqual(calls, []);
  }
});

test('concurrent auth/risk during refresh invalidates recovery before profile success', async () => {
  for (const code of ['auth', 'risk-control'] as const) {
    const clock = new RecoveryClock();
    const governor = new AccountSessionGovernor({ mode: 'enforce', cooldownBaseMs: 10, cooldownMaxMs: 100, jitterRatio: 0, clock });
    governor.recordOutcome('job', 'auth');
    clock.advance(10);
    const probeError = new WeiboApiError('primary info response was malformed', 'malformed');
    await assert.rejects(governor.executeProbe(async () => { throw probeError; }), WeiboApiError);

    const calls: string[] = [];
    const recovered = await recoverSessionAfterProbeFailure(governor, probeError, {
      refreshSession: async () => {
        calls.push('refresh');
        governor.recordError(
          'latest',
          new WeiboApiError(code === 'auth' ? 'login required' : 'verification required', code),
        );
      },
      syncCookies: async () => { calls.push('cookies'); },
      queryPrimaryInfo: async () => {
        calls.push('profile');
        return { profile: { id: 'fresh-profile' } };
      },
    });

    assert.equal(recovered, false);
    assert.deepEqual(calls, ['refresh', 'cookies', 'profile']);
    assert.equal(governor.sessionStatus, 'degraded');
    assert.equal(governor.breakerState, 'open');
    assert.ok(governor.remainingCooldownMs() > 0, 'concurrent risk keeps its breaker cooldown');
  }
});

test('successful recovery preserves an independent rate-limit pacing window', async () => {
  const clock = new RecoveryClock();
  const governor = new AccountSessionGovernor({
    mode: 'enforce',
    burst: 2,
    refillIntervalMs: 100,
    latestHeadroom: 0,
    cooldownBaseMs: 1000,
    cooldownMaxMs: 5000,
    jitterRatio: 0,
    clock,
  });
  governor.recordOutcome('job', 'auth');
  clock.advance(1000);
  const probeError = new WeiboApiError('primary info response was malformed', 'malformed');
  await assert.rejects(governor.executeProbe(async () => { throw probeError; }), WeiboApiError);

  const recovered = await recoverSessionAfterProbeFailure(governor, probeError, {
    refreshSession: async () => undefined,
    syncCookies: async () => undefined,
    queryPrimaryInfo: async () => {
      governor.recordOutcome('latest', 'rate-limit');
      return { profile: { id: 'rate-limited-profile' } };
    },
  });

  assert.equal(recovered, true);
  assert.equal(governor.sessionStatus, 'active');
  assert.equal(governor.breakerState, 'closed');
  await governor.acquire('latest');
  const paced = await governor.acquire('latest');
  assert.equal(paced.waitedMs, 200, 'rate-limit keeps the doubled refill interval after recovery');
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
