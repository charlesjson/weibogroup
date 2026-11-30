import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { WeiboApiError } from '../../weibo/api.js';
import { ScriptedWeiboGateway, rawWeiboMessage } from '../../testing/fake-weibo.js';
import {
  AccountSessionGovernor,
  GovernorAbortedError,
  GovernorPausedError,
  type GovernorClock,
  withGovernor,
} from './governor.js';

class ManualClock implements GovernorClock {
  current: number = 0;
  sleeps: number[] = [];

  now(): number {
    return this.current;
  }

  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    this.current += ms;
  }

  advance(ms: number): void {
    this.current += ms;
  }
}

describe('AccountSessionGovernor', () => {
  test('gateway timings separate rate-limit waits from upstream time, including failures', async () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      burst: 1,
      refillIntervalMs: 1000,
      latestHeadroom: 0,
      jitterRatio: 0,
      clock,
    });
    await governor.acquire('job');
    const recorded: Array<{ governorWaitMs: number; upstreamMs: number }> = [];
    const gateway: ReturnType<typeof withGovernor> = withGovernor(
      {
        async queryMessages() {
          clock.advance(75);
          throw new Error('upstream failed');
        },
      },
      governor,
      'job',
    );
    await assert.rejects(
      gateway.queryMessages('group', '0', 20, (timing) => recorded.push(timing)),
      /upstream failed/,
    );
    assert.deepEqual(recorded, [{ governorWaitMs: 1000, upstreamMs: 75 }]);
  });
  test('enforces burst capacity and refills with an injected clock', async () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      burst: 2,
      refillIntervalMs: 1000,
      latestHeadroom: 0,
      jitterRatio: 0,
      clock,
    });

    assert.equal((await governor.acquire('job')).waitedMs, 0);
    assert.equal((await governor.acquire('job')).waitedMs, 0);
    assert.equal((await governor.acquire('job')).waitedMs, 1000);
    assert.deepEqual(clock.sleeps, [1000]);
  });

  test('reserves headroom for latest requests ahead of background work', async () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      burst: 3,
      refillIntervalMs: 1000,
      latestHeadroom: 1,
      jitterRatio: 0,
      clock,
    });

    await governor.acquire('job');
    assert.equal((await governor.acquire('latest')).waitedMs, 0);
    assert.equal((await governor.acquire('command')).waitedMs, 1000);
    assert.equal((await governor.acquire('job')).waitedMs, 2000);
  });

  test('opens, half-opens and closes the breaker from outcomes', () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      cooldownBaseMs: 1000,
      cooldownMaxMs: 5000,
      clock,
    });

    governor.recordOutcome('job', 'auth');
    assert.equal(governor.breakerState, 'open');
    assert.equal(governor.sessionStatus, 'degraded');
    clock.advance(1000);
    assert.equal(governor.breakerState, 'open');

    governor.recordProbeSuccess();
    clock.advance(1000);
    assert.equal(governor.breakerState, 'closed');
    assert.equal(governor.sessionStatus, 'active');
  });

  test('malformed opens the breaker on session-bearing paths', async () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      cooldownBaseMs: 1000,
      cooldownMaxMs: 5000,
      clock,
    });

    await assert.rejects(
      governor.execute('job', async () => {
        throw new WeiboApiError('history failed (malformed)', 'malformed');
      }),
    );

    assert.equal(governor.sessionStatus, 'degraded');
    assert.equal(governor.breakerState, 'open');
  });

  test('best-effort malformed (profile/fid) does not degrade the account or open the breaker', async () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      cooldownBaseMs: 1000,
      cooldownMaxMs: 5000,
      clock,
    });

    await assert.rejects(
      governor.execute(
        'job',
        async () => {
          throw new WeiboApiError('profile endpoint failed (malformed)', 'malformed');
        },
        { malformedIsTransient: true },
      ),
    );

    assert.notEqual(governor.sessionStatus, 'degraded');
    assert.equal(governor.breakerState, 'closed');
  });

  test('best-effort mode still degrades on a genuine auth/risk-control signal', async () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      cooldownBaseMs: 1000,
      cooldownMaxMs: 5000,
      clock,
    });

    await assert.rejects(
      governor.execute(
        'job',
        async () => {
          throw new WeiboApiError('profile blocked (risk-control)', 'risk-control');
        },
        { malformedIsTransient: true },
      ),
    );

    assert.equal(governor.sessionStatus, 'degraded');
    assert.equal(governor.breakerState, 'open');
  });

  test('probe decisions distinguish degraded sessions from needs-login sessions', () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'observe',
      cooldownBaseMs: 1000,
      cooldownMaxMs: 5000,
      clock,
    });

    governor.recordOutcome('job', 'risk');
    clock.advance(1000);
    assert.equal(governor.shouldProbe(), true);
    assert.equal(governor.recordConfirmedAuthFailure(), 'needs-login');
    assert.equal(governor.shouldPauseBackgroundWork(), false);

    clock.advance(5000);
    assert.equal(governor.shouldProbe(), true);
    assert.equal(governor.recordProbeSuccess(), 'degraded');
    assert.equal(governor.breakerState, 'half-open');
    assert.equal(governor.shouldPauseBackgroundWork(), false);
  });

  test('needs-login rejects ordinary acquisition until an auth probe succeeds', async () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      cooldownBaseMs: 1000,
      cooldownMaxMs: 5000,
      jitterRatio: 0,
      clock,
    });
    governor.recordOutcome('job', 'auth');
    clock.advance(1000);
    governor.recordConfirmedAuthFailure();
    clock.advance(5000);

    await assert.rejects(
      governor.execute('latest', async () => 'must not run'),
      GovernorPausedError,
    );
    assert.equal(governor.sessionStatus, 'needs-login');

    const result: string = await governor.executeProbe(async () => 'ok');
    assert.equal(result, 'ok');
    assert.equal(governor.sessionStatus, 'degraded');
    assert.equal(governor.breakerState, 'half-open');
  });

  test('inconclusive malformed, timeout, HTTP and unknown probes stay transient and keep acquisition available', async () => {
    const cases: { label: string; error: Error }[] = [
      { label: 'malformed', error: new WeiboApiError('primary info probe failed (malformed)', 'malformed') },
      { label: 'timeout', error: new WeiboApiError('primary info probe failed (timeout)', 'timeout') },
      { label: 'http', error: new WeiboApiError('primary info probe failed (http)', 'http') },
      { label: 'unknown', error: new Error('primary info probe failed (unknown)') },
    ];
    for (const { label, error } of cases) {
      const clock: ManualClock = new ManualClock();
      const governor: AccountSessionGovernor = new AccountSessionGovernor({
        mode: 'enforce',
        cooldownBaseMs: 1000,
        cooldownMaxMs: 5000,
        jitterRatio: 0,
        clock,
      });
      governor.recordOutcome('job', 'auth');
      clock.advance(1000);

      await assert.rejects(
        governor.executeProbe(async () => {
          throw error;
        }),
        new RegExp(label),
      );

      assert.equal(governor.sessionStatus, 'degraded');
      assert.equal(governor.breakerState, 'half-open');
      assert.equal(governor.shouldPauseBackgroundWork(), false);
      assert.equal(governor.snapshot().counters.job.transient, 1);
      assert.equal(governor.snapshot().counters.job.risk, undefined);
      assert.equal(await governor.execute('latest', async () => 'latest-ok'), 'latest-ok');
    }
  });

  test('an explicit auth probe failure still latches needs-login', async () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      cooldownBaseMs: 1000,
      cooldownMaxMs: 5000,
      jitterRatio: 0,
      clock,
    });
    governor.recordOutcome('job', 'auth');
    clock.advance(1000);

    await assert.rejects(
      governor.executeProbe(async () => {
        throw new WeiboApiError('login required', 'auth');
      }),
    );

    assert.equal(governor.sessionStatus, 'needs-login');
    assert.equal(governor.breakerState, 'open');
    assert.equal(governor.shouldPauseBackgroundWork(), true);
  });

  test('an explicit risk-control probe remains degraded behind the breaker', async () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      cooldownBaseMs: 1000,
      cooldownMaxMs: 5000,
      jitterRatio: 0,
      clock,
    });
    governor.recordOutcome('job', 'risk');
    clock.advance(1000);

    await assert.rejects(
      governor.executeProbe(async () => {
        throw new WeiboApiError('verification required', 'risk-control');
      }),
    );

    assert.equal(governor.sessionStatus, 'degraded');
    assert.equal(governor.breakerState, 'open');
    assert.equal(governor.shouldPauseBackgroundWork(), true);
  });

  test('rate-limit and degraded states double the refill interval during cooldown', async () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      burst: 2,
      refillIntervalMs: 1000,
      latestHeadroom: 0,
      cooldownBaseMs: 5000,
      jitterRatio: 0,
      clock,
    });

    await governor.acquire('latest');
    await governor.acquire('latest');
    governor.recordOutcome('latest', 'rate-limit');
    assert.equal((await governor.acquire('latest')).waitedMs, 2000);

    governor.recordOutcome('job', 'auth');
    clock.advance(5000);
    await governor.executeProbe(async () => undefined);
    await governor.acquire('latest');
    assert.equal((await governor.acquire('latest')).waitedMs, 2000);
  });

  test('observe mode keeps legacy job cooldowns while enforce exposes dynamic cooldowns', () => {
    const clock: ManualClock = new ManualClock();
    const observe: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'observe',
      cooldownBaseMs: 42_000,
      clock,
    });
    const enforce: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      cooldownBaseMs: 42_000,
      clock,
    });
    observe.recordOutcome('job', 'auth');
    enforce.recordOutcome('job', 'auth');

    assert.equal(observe.sessionFailureDelayMs(300_000), 300_000);
    assert.equal(enforce.sessionFailureDelayMs(300_000), 42_000);
  });

  test('degraded sessions expose doubled queue pacing until the cooldown ends', () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      cooldownBaseMs: 1000,
      clock,
    });
    governor.recordOutcome('job', 'auth');
    governor.recordProbeSuccess();

    assert.equal(governor.queuePacingMultiplier(), 2);
    clock.advance(1000);
    assert.equal(governor.queuePacingMultiplier(), 1);
  });

  test('observe mode records requests and outcomes without delaying the gateway', async () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'observe',
      burst: 1,
      refillIntervalMs: 10_000,
      clock,
    });
    const gateway: ReturnType<typeof withGovernor> = withGovernor(
      new ScriptedWeiboGateway([
        { messages: [rawWeiboMessage('1', 1)] },
        new WeiboApiError('login required', 'auth'),
      ]),
      governor,
      'job',
    );

    assert.equal((await gateway.queryMessages('group-1', '0', 20)).messages?.length, 1);
    await assert.rejects(gateway.queryMessages('group-1', '0', 20), WeiboApiError);
    const snapshot: ReturnType<typeof governor.snapshot> = governor.snapshot();
    assert.equal(snapshot.requestsLastMin, 2);
    assert.equal(snapshot.counters.job.ok, 1);
    assert.equal(snapshot.counters.job.auth, 1);
    assert.deepEqual(clock.sleeps, []);
  });

  test('execute governs non-queryMessages Weibo calls', async () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({ mode: 'observe', clock });

    await assert.rejects(
      governor.execute('job', async () => {
        throw new WeiboApiError('login required', 'auth');
      }),
      WeiboApiError,
    );

    const snapshot: ReturnType<typeof governor.snapshot> = governor.snapshot();
    assert.equal(snapshot.requestsLastMin, 1);
    assert.equal(snapshot.counters.job.auth, 1);
    assert.equal(governor.sessionStatus, 'degraded');
  });

  test('external viewer requests are counted and deducted from the next refill window', async () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      burst: 2,
      refillIntervalMs: 1000,
      latestHeadroom: 0,
      jitterRatio: 0,
      clock,
    });

    governor.recordExternalRequests(2);

    const snapshot: ReturnType<typeof governor.snapshot> = governor.snapshot();
    assert.equal(snapshot.requestsLastMin, 2);
    assert.equal(snapshot.counters.command.ok, 2);
    assert.equal((await governor.acquire('command')).waitedMs, 1000);
  });

  test('snapshot exposes rolling one-hour crawler activity metrics', () => {
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({ mode: 'observe', clock });

    governor.recordOutcome('job', 'auth');
    governor.recordPagePersisted(12);
    governor.recordCommandFinished(250);
    let snapshot: ReturnType<typeof governor.snapshot> = governor.snapshot();
    assert.equal(snapshot.counters.job.auth, 1);
    assert.deepEqual(snapshot.metrics, {
      pagesPersisted: 1,
      messagesSaved: 12,
      breakerTrips: 1,
      commandsFinished: 1,
      commandLatencyMsTotal: 250,
    });

    clock.advance(60 * 60 * 1000 + 1);
    snapshot = governor.snapshot();
    assert.equal(snapshot.counters.job.auth, undefined);
    assert.deepEqual(snapshot.metrics, {
      pagesPersisted: 0,
      messagesSaved: 0,
      breakerTrips: 0,
      commandsFinished: 0,
      commandLatencyMsTotal: 0,
    });
  });

  test('emits the required structured breaker, probe and session events', () => {
    const clock: ManualClock = new ManualClock();
    const events: string[] = [];
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      cooldownBaseMs: 1000,
      cooldownMaxMs: 1000,
      clock,
      onEvent: (event) => events.push(event),
    });

    governor.recordOutcome('job', 'auth');
    clock.advance(1000);
    governor.recordConfirmedAuthFailure();

    assert.deepEqual(events, [
      'session.status_changed',
      'governor.breaker_open',
      'session.status_changed',
      'governor.probe_result',
    ]);
  });

  test('a backward wall-clock step re-anchors refill instead of starving the bucket', async () => {
    const clock: ManualClock = new ManualClock();
    clock.current = 8 * 60 * 60 * 1000; // process ran 8h on a wrong (fast) wall clock
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      burst: 2,
      refillIntervalMs: 1000,
      latestHeadroom: 0,
      jitterRatio: 0,
      clock,
    });
    await governor.acquire('job');
    await governor.acquire('job'); // bucket drained under the wrong clock

    clock.current = 0; // NTP steps the clock back eight hours

    // Pre-fix, refill() clamped elapsed to 0 without re-anchoring lastRefillAt,
    // so this acquire slept until the wall clock caught back up (~8 hours).
    const { waitedMs }: Awaited<ReturnType<typeof governor.acquire>> = await governor.acquire('job');
    assert.ok(waitedMs <= 2000, `expected prompt refill after rollback, waited ${waitedMs}ms`);
  });

  test('a backward wall-clock step caps pre-step cooldown windows at their maxima', async () => {
    const clock: ManualClock = new ManualClock();
    clock.current = 8 * 60 * 60 * 1000;
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      burst: 2,
      refillIntervalMs: 1000,
      latestHeadroom: 0,
      jitterRatio: 0,
      cooldownBaseMs: 1000,
      cooldownMaxMs: 5000,
      clock,
    });
    governor.recordOutcome('job', 'rate-limit'); // rateLimitUntil anchored pre-step

    clock.current = 0;

    // The doubled (rate-limited) refill interval must not persist for the width
    // of the step: one acquire triggers the re-anchor, after which the slowdown
    // window is at most cooldownBaseMs from the corrected clock.
    await governor.acquire('job');
    await governor.acquire('job');
    const { waitedMs }: Awaited<ReturnType<typeof governor.acquire>> = await governor.acquire('job');
    assert.ok(waitedMs <= 4000, `expected capped slowdown after rollback, waited ${waitedMs}ms`);
  });

  test('acquire aborts promptly when shouldStop triggers during wait', async () => {
    let stop: boolean = false;
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      burst: 1,
      refillIntervalMs: 10_000,
      latestHeadroom: 0,
      jitterRatio: 0,
      shouldStop: () => stop,
    });
    await governor.acquire('job');
    const started: number = Date.now();
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      stop = true;
    }, 30);
    try {
      await assert.rejects(() => governor.acquire('job'), GovernorAbortedError);
    } finally {
      clearTimeout(timer);
    }
    assert.ok(Date.now() - started < 2_000, 'acquire must abort promptly on shutdown');
  });

  test('execute aborts with GovernorPausedError if breaker opens while waiting for tokens', async () => {
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      burst: 1,
      refillIntervalMs: 10_000,
      latestHeadroom: 0,
      cooldownBaseMs: 60_000,
      jitterRatio: 0,
    });
    await governor.acquire('job');
    const started: number = Date.now();
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      governor.recordOutcome('latest', 'auth');
    }, 30);
    try {
      await assert.rejects(() => governor.execute('job', async () => 'should not run'), GovernorPausedError);
    } finally {
      clearTimeout(timer);
    }
    assert.ok(Date.now() - started < 2_000, 'execute must not sleep through breaker cooldown');
  });

  test('needs-login blocks direct acquire even after cooldown elapses', async () => {
    let stop: boolean = false;
    const clock: ManualClock = new ManualClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      cooldownBaseMs: 1000,
      cooldownMaxMs: 5000,
      jitterRatio: 0,
      clock,
      shouldStop: () => stop,
    });
    governor.recordConfirmedAuthFailure();
    clock.advance(10_000);
    const originalSleep: (ms: number) => Promise<void> = clock.sleep.bind(clock);
    clock.sleep = async (ms) => {
      await originalSleep(ms);
      stop = true;
    };
    await assert.rejects(() => governor.acquire('latest'), GovernorAbortedError);
    assert.deepEqual(
      clock.sleeps,
      [1000],
      'needs-login must not release ordinary acquire at cooldown expiry',
    );
  });
});
