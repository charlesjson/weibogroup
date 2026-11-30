import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountSessionGovernor } from './governor.js';
import { recoverSessionAfterProbeFailure, refreshLoginSession } from './session.js';
import { WeiboApiError } from '../../weibo/api.js';

class RecoveryClock {
  current: number = 0;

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

test('malformed probe refreshes startup session, validates profile, and closes governor', async () => {
  const clock: RecoveryClock = new RecoveryClock();
  const governor: AccountSessionGovernor = new AccountSessionGovernor({
    mode: 'enforce',
    cooldownBaseMs: 10,
    cooldownMaxMs: 100,
    jitterRatio: 0,
    clock,
  });
  governor.recordOutcome('job', 'auth');
  clock.advance(10);

  const probeError: WeiboApiError = new WeiboApiError('primary info response was malformed', 'malformed');
  await assert.rejects(
    governor.executeProbe(async () => {
      throw probeError;
    }),
    WeiboApiError,
  );
  assert.equal(governor.sessionStatus, 'degraded');
  assert.equal(governor.breakerState, 'half-open');

  const calls: string[] = [];
  const recovered: boolean = await recoverSessionAfterProbeFailure(governor, probeError, {
    refreshSession: async () => {
      calls.push('refresh');
      assert.equal(governor.breakerState, 'open', 'refresh starts while governor is paused');
    },
    syncCookies: async () => {
      calls.push('cookies');
    },
    queryPrimaryInfo: async () => {
      calls.push('profile');
      return { profile: { id: '8014516591' } };
    },
  });

  assert.equal(recovered, true);
  assert.deepEqual(calls, ['refresh', 'cookies', 'profile']);
  assert.equal(governor.sessionStatus, 'active');
  assert.equal(governor.breakerState, 'closed');
  assert.equal(
    governor.snapshot().metrics.breakerTrips,
    1,
    'historical trip remains observable after recovery',
  );
});

test('failed refresh, cookie sync, or profile validation keeps governor degraded/open and applies cooldown', async () => {
  for (const failure of ['refresh', 'cookies', 'profile'] as const) {
    const clock: RecoveryClock = new RecoveryClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      cooldownBaseMs: 10,
      cooldownMaxMs: 100,
      jitterRatio: 0,
      clock,
    });
    governor.recordOutcome('job', 'auth');
    clock.advance(10);
    const probeError: WeiboApiError = new WeiboApiError('primary info response was malformed', 'malformed');
    await assert.rejects(
      governor.executeProbe(async () => {
        throw probeError;
      }),
      WeiboApiError,
    );

    const calls: string[] = [];
    const recovered: boolean = await recoverSessionAfterProbeFailure(governor, probeError, {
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
    const clock: RecoveryClock = new RecoveryClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      cooldownBaseMs: 10,
      cooldownMaxMs: 100,
      jitterRatio: 0,
      clock,
    });
    governor.recordOutcome('job', code === 'auth' ? 'auth' : 'risk');
    clock.advance(10);
    const probeError: WeiboApiError = new WeiboApiError(`primary info ${code}`, code);
    await assert.rejects(
      governor.executeProbe(async () => {
        throw probeError;
      }),
      WeiboApiError,
    );
    const calls: string[] = [];

    const recovered: boolean = await recoverSessionAfterProbeFailure(governor, probeError, {
      refreshSession: async () => {
        calls.push('refresh');
      },
      syncCookies: async () => {
        calls.push('cookies');
      },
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
  const probeError: WeiboApiError = new WeiboApiError('primary info response was malformed', 'malformed');
  const cases: AccountSessionGovernor[] = [
    (() => {
      const clock: RecoveryClock = new RecoveryClock();
      const governor: AccountSessionGovernor = new AccountSessionGovernor({
        mode: 'enforce',
        cooldownBaseMs: 10,
        clock,
      });
      governor.recordOutcome('job', 'auth');
      return governor;
    })(),
    (() => {
      const clock: RecoveryClock = new RecoveryClock();
      const governor: AccountSessionGovernor = new AccountSessionGovernor({
        mode: 'observe',
        cooldownBaseMs: 10,
        clock,
      });
      governor.recordProbeSuccess();
      return governor;
    })(),
  ];

  for (const governor of cases) {
    const calls: string[] = [];
    const recovered: boolean = await recoverSessionAfterProbeFailure(governor, probeError, {
      refreshSession: async () => {
        calls.push('refresh');
      },
      syncCookies: async () => {
        calls.push('cookies');
      },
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
    const clock: RecoveryClock = new RecoveryClock();
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: 'enforce',
      cooldownBaseMs: 10,
      cooldownMaxMs: 100,
      jitterRatio: 0,
      clock,
    });
    governor.recordOutcome('job', 'auth');
    clock.advance(10);
    const probeError: WeiboApiError = new WeiboApiError('primary info response was malformed', 'malformed');
    await assert.rejects(
      governor.executeProbe(async () => {
        throw probeError;
      }),
      WeiboApiError,
    );

    const calls: string[] = [];
    const recovered: boolean = await recoverSessionAfterProbeFailure(governor, probeError, {
      refreshSession: async () => {
        calls.push('refresh');
        governor.recordError(
          'latest',
          new WeiboApiError(code === 'auth' ? 'login required' : 'verification required', code),
        );
      },
      syncCookies: async () => {
        calls.push('cookies');
      },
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
  const clock: RecoveryClock = new RecoveryClock();
  const governor: AccountSessionGovernor = new AccountSessionGovernor({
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
  const probeError: WeiboApiError = new WeiboApiError('primary info response was malformed', 'malformed');
  await assert.rejects(
    governor.executeProbe(async () => {
      throw probeError;
    }),
    WeiboApiError,
  );

  const recovered: boolean = await recoverSessionAfterProbeFailure(governor, probeError, {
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
  const paced: Awaited<ReturnType<typeof governor.acquire>> = await governor.acquire('latest');
  assert.equal(paced.waitedMs, 200, 'rate-limit keeps the doubled refill interval after recovery');
});

test('explicit auth error during recovery validation latches needs-login instead of staying degraded', async () => {
  const clock: RecoveryClock = new RecoveryClock();
  const governor: AccountSessionGovernor = new AccountSessionGovernor({
    mode: 'enforce',
    cooldownBaseMs: 10,
    cooldownMaxMs: 100,
    jitterRatio: 0,
    clock,
  });
  governor.recordOutcome('job', 'auth');
  clock.advance(10);
  const probeError: WeiboApiError = new WeiboApiError('primary info response was malformed', 'malformed');
  await assert.rejects(
    governor.executeProbe(async () => {
      throw probeError;
    }),
    WeiboApiError,
  );

  const recovered: boolean = await recoverSessionAfterProbeFailure(governor, probeError, {
    refreshSession: async () => undefined,
    syncCookies: async () => undefined,
    queryPrimaryInfo: async () => {
      throw new WeiboApiError('login required', 'auth');
    },
  });

  assert.equal(recovered, false);
  assert.equal(governor.sessionStatus, 'needs-login');
  assert.equal(governor.breakerState, 'open');
});

test('refreshLoginSession uses a dedicated temporary tab and never navigates the shared chat page', async () => {
  let mainPageNavigations: number = 0;
  const tempNavigations: string[] = [];
  let tempClosed: boolean = false;
  const tempPage: { goto(url: string): Promise<void>; close(): Promise<void> } = {
    async goto(url: string) {
      tempNavigations.push(url);
    },
    async close() {
      tempClosed = true;
    },
  };
  const sharedPage: {
    goto(): Promise<void>;
    context(): { newPage(): Promise<{ goto(url: string): Promise<void>; close(): Promise<void> }> };
  } = {
    async goto() {
      mainPageNavigations += 1;
    },
    context() {
      return {
        async newPage() {
          return tempPage;
        },
      };
    },
  };

  let stop: boolean = false;
  await refreshLoginSession(
    sharedPage as never,
    { chatUrl: 'https://api.weibo.com/chat#/chat' } as never,
    () => {
      const current: boolean = stop;
      stop = true;
      return current;
    },
  );

  assert.equal(mainPageNavigations, 0);
  assert.deepEqual(tempNavigations, ['https://weibo.com']);
  assert.equal(tempClosed, true);
});
