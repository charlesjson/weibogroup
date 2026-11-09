import assert from 'node:assert/strict';
import test from 'node:test';
import { createSingleFlight, isRuleCacheExpired, matcherReconcileIntervalMs, startMatcher } from './matcher-service.js';
import { ChatDatabase } from '../db/index.js';

for (const failure of ['rules', 'reconcile', 'claim', 'slow reconcile'] as const) {
  test(`matcher keeps ticking after initial ${failure} disruption`, async (t) => {
    const previousConfig = process.env.WEIBO_CHAT_CONFIG;
    process.env.WEIBO_CHAT_CONFIG = 'config.example.json';
    const signals = ['SIGINT', 'SIGTERM'] as const;
    const originalListeners = signals.map((signal) => process.listeners(signal));
    const db = new ChatDatabase('postgresql://localhost/unused');
    t.after(async () => {
      if (previousConfig === undefined) delete process.env.WEIBO_CHAT_CONFIG;
      else process.env.WEIBO_CHAT_CONFIG = previousConfig;
      signals.forEach((signal, i) => {
        for (const listener of process.listeners(signal)) {
          if (!originalListeners[i].includes(listener)) process.removeListener(signal, listener);
        }
      });
      await db.close();
    });
    t.mock.timers.enable({ apis: ['setInterval'] });
    t.mock.method(ChatDatabase, 'open', async () => db);
    let disconnected = true;
    let claims = 0;
    let releaseReconcile: (() => void) | undefined;
    const checkConnection = (stage: typeof failure) => {
      if (disconnected && failure === stage) throw new Error('Connection terminated unexpectedly');
    };
    t.mock.method(db.rules, 'listEnabledRulesForMatcher', async () => { checkConnection('rules'); return []; });
    t.mock.method(db.alerts, 'backfillAlertEventsFromMessages', async () => {
      checkConnection('reconcile');
      if (failure === 'slow reconcile') await new Promise<void>((resolve) => { releaseReconcile = resolve; });
      return 0;
    });
    t.mock.method(db.activity, 'pruneOlderThan', async () => 0);
    t.mock.method(db.quoteRepairs, 'runBatch', async () => ({ repaired: 0, deferred: 0 }));
    t.mock.method(db.alerts, 'claimPendingAlertEvents', async () => { checkConnection('claim'); claims++; return []; });

    const startup = startMatcher();
    if (failure === 'slow reconcile') {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(claims > 0, 'matching starts while reconciliation is still blocked');
    } else {
      await assert.doesNotReject(startup, 'a transient startup query must not permanently stop matching');
    }
    disconnected = false;
    const before = claims;
    t.mock.timers.tick(5_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(claims > before, 'matching resumes on the next tick after the database recovers');
    releaseReconcile?.();
    await startup;
  });
}

test('rule cache expires after its TTL', () => {
  assert.equal(isRuleCacheExpired(1_000, 10_999, 10_000), false);
  assert.equal(isRuleCacheExpired(1_000, 11_000, 10_000), true);
});

test('rule cache refreshes defensively if the supplied clock moves backwards', () => {
  assert.equal(isRuleCacheExpired(20_000, 12_000, 10_000), true);
});

test('an uninitialized rule cache timestamp is expired', () => {
  assert.equal(isRuleCacheExpired(0, 1, 10_000), true);
});

test('single-flight coalesces overlapping matcher ticks and allows the next tick afterwards', async () => {
  let calls = 0;
  let release: (() => void) | undefined;
  const run = createSingleFlight(async () => {
    calls += 1;
    await new Promise<void>((resolve) => { release = resolve; });
    return calls;
  });

  const first = run();
  const overlapping = run();
  assert.equal(calls, 1);
  release?.();
  assert.equal(await first, 1);
  assert.equal(await overlapping, 1);

  const next = run();
  assert.equal(calls, 2);
  release?.();
  assert.equal(await next, 2);
});

test('single-flight clears a rejected task so a later matcher tick can retry', async () => {
  let calls = 0;
  const run = createSingleFlight(async () => {
    calls += 1;
    if (calls === 1) throw new Error('temporary failure');
    return 'ok';
  });

  await assert.rejects(run(), /temporary failure/);
  assert.equal(await run(), 'ok');
  assert.equal(calls, 2);
});

test('single-flight exposes a shutdown drain for the current task', async () => {
  let release: (() => void) | undefined;
  const run = createSingleFlight(async () => {
    await new Promise<void>((resolve) => { release = resolve; });
  });

  void run();
  let drained = false;
  const drain = run.waitForIdle().then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(drained, false);
  release?.();
  await drain;
  assert.equal(drained, true);
});

test('matcher reconciliation defaults to 15 minutes and rejects unsafe short/invalid values', () => {
  assert.equal(matcherReconcileIntervalMs(undefined), 15 * 60 * 1000);
  assert.equal(matcherReconcileIntervalMs('60000'), 60_000);
  assert.equal(matcherReconcileIntervalMs('30000'), 60_000);
  assert.equal(matcherReconcileIntervalMs('999999999999'), 2_147_483_647);
  assert.equal(matcherReconcileIntervalMs('invalid'), 15 * 60 * 1000);
});
