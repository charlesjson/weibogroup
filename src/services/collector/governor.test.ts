import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { WeiboApiError } from '../../weibo/api.js';
import { ScriptedWeiboGateway, rawWeiboMessage } from '../../testing/fake-weibo.js';
import { AccountSessionGovernor, type GovernorClock, withGovernor } from './governor.js';

class ManualClock implements GovernorClock {
  current = 0;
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
  test('enforces burst capacity and refills with an injected clock', async () => {
    const clock = new ManualClock();
    const governor = new AccountSessionGovernor({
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
    const clock = new ManualClock();
    const governor = new AccountSessionGovernor({
      mode: 'enforce',
      burst: 3,
      refillIntervalMs: 1000,
      latestHeadroom: 1,
      jitterRatio: 0,
      clock,
    });

    await governor.acquire('job');
    await governor.acquire('job');
    assert.equal((await governor.acquire('latest')).waitedMs, 0);
    assert.equal((await governor.acquire('job')).waitedMs, 2000);
  });

  test('opens, half-opens and closes the breaker from outcomes', () => {
    const clock = new ManualClock();
    const governor = new AccountSessionGovernor({ mode: 'enforce', cooldownBaseMs: 1000, cooldownMaxMs: 5000, clock });

    governor.recordOutcome('job', 'auth');
    assert.equal(governor.breakerState, 'open');
    assert.equal(governor.sessionStatus, 'degraded');
    clock.advance(1000);
    assert.equal(governor.breakerState, 'half-open');

    governor.recordOutcome('latest', 'ok');
    assert.equal(governor.breakerState, 'closed');
    assert.equal(governor.sessionStatus, 'active');
  });

  test('probe decisions distinguish degraded sessions from needs-login sessions', () => {
    const clock = new ManualClock();
    const governor = new AccountSessionGovernor({ mode: 'observe', cooldownBaseMs: 1000, cooldownMaxMs: 5000, clock });

    governor.recordOutcome('job', 'risk');
    clock.advance(1000);
    assert.equal(governor.shouldProbe(), true);
    assert.equal(governor.recordProbeResult(false), 'needs-login');
    assert.equal(governor.shouldPauseBackgroundWork(), true);

    assert.equal(governor.recordProbeResult(true), 'degraded');
    assert.equal(governor.breakerState, 'half-open');
    assert.equal(governor.shouldPauseBackgroundWork(), false);
  });

  test('observe mode records requests and outcomes without delaying the gateway', async () => {
    const clock = new ManualClock();
    const governor = new AccountSessionGovernor({ mode: 'observe', burst: 1, refillIntervalMs: 10_000, clock });
    const gateway = withGovernor(
      new ScriptedWeiboGateway([
        { messages: [rawWeiboMessage('1', 1)] },
        new WeiboApiError('login required', 'auth'),
      ]),
      governor,
      'job',
    );

    assert.equal((await gateway.queryMessages('group-1', '0', 20)).messages?.length, 1);
    await assert.rejects(gateway.queryMessages('group-1', '0', 20), WeiboApiError);
    const snapshot = governor.snapshot();
    assert.equal(snapshot.requestsLastMin, 2);
    assert.equal(snapshot.counters.job.ok, 1);
    assert.equal(snapshot.counters.job.auth, 1);
    assert.deepEqual(clock.sleeps, []);
  });

  test('execute governs non-queryMessages Weibo calls', async () => {
    const clock = new ManualClock();
    const governor = new AccountSessionGovernor({ mode: 'observe', clock });

    await assert.rejects(
      governor.execute('job', async () => {
        throw new WeiboApiError('login required', 'auth');
      }),
      WeiboApiError,
    );

    const snapshot = governor.snapshot();
    assert.equal(snapshot.requestsLastMin, 1);
    assert.equal(snapshot.counters.job.auth, 1);
    assert.equal(governor.sessionStatus, 'degraded');
  });

  test('external viewer requests are counted and deducted from the next refill window', async () => {
    const clock = new ManualClock();
    const governor = new AccountSessionGovernor({
      mode: 'enforce',
      burst: 2,
      refillIntervalMs: 1000,
      latestHeadroom: 0,
      jitterRatio: 0,
      clock,
    });

    governor.recordExternalRequests(2);

    const snapshot = governor.snapshot();
    assert.equal(snapshot.requestsLastMin, 2);
    assert.equal(snapshot.counters.command.ok, 2);
    assert.equal((await governor.acquire('command')).waitedMs, 1000);
  });
});
