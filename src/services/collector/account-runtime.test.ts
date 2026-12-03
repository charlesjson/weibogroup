import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  renewAccountLeaseWithFence,
  runIndependentWatchdog,
  shutdownAccountRuntimeResources,
} from './account-runtime.js';

test('watchdog maintenance keeps running while an acquisition quantum is blocked', async () => {
  let releaseAcquisition!: () => void;
  let acquisitionFinished: boolean = false;
  const acquisition: Promise<void> = new Promise<void>((resolve) => {
    releaseAcquisition = resolve;
  }).then(() => {
    acquisitionFinished = true;
  });
  let passes: number = 0;
  let stop: boolean = false;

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

test('shutdown closes session before awaiting realtimeDone so WebIM reads abort immediately', async () => {
  const order: string[] = [];
  let releaseLongPoll!: () => void;
  const realtimeDone: Promise<void> = new Promise<void>((resolve) => {
    releaseLongPoll = resolve;
  }).then(() => {
    order.push('realtimeDone');
  });

  await shutdownAccountRuntimeResources({
    stopFlags: () => order.push('stopFlags'),
    drainFidQueue: async () => {
      await Promise.resolve();
      order.push('fid metadata saved');
    },
    closeSession: async () => {
      order.push('closeSession');
      // Closing the session interrupts an outstanding WebIM read.
      releaseLongPoll();
    },
    realtimeDone,
  });

  assert.deepEqual(order, ['stopFlags', 'fid metadata saved', 'closeSession', 'realtimeDone']);
});

test('renewAccountLeaseWithFence retains lease during brief DB errors and drops it past local TTL', async () => {
  const state: { leaseHeld: boolean; lastLeaseOkMonoMs: number } = {
    leaseHeld: true,
    lastLeaseOkMonoMs: 1_000,
  };

  // Transient error within 120 s TTL window keeps ownership.
  const transient: Awaited<ReturnType<typeof renewAccountLeaseWithFence>> = await renewAccountLeaseWithFence(
    async () => {
      throw new Error('connection reset');
    },
    state,
    120_000,
    60_000,
  );
  assert.equal(state.leaseHeld, true);
  assert.equal(transient.expiredLocally, false);

  // Error once past local TTL drops ownership so partitioned worker stops.
  const expired: Awaited<ReturnType<typeof renewAccountLeaseWithFence>> = await renewAccountLeaseWithFence(
    async () => {
      throw new Error('still disconnected');
    },
    state,
    120_000,
    121_000,
  );
  assert.equal(state.leaseHeld, false);
  assert.equal(expired.expiredLocally, true);

  // Explicit false from DB drops lease immediately regardless of TTL.
  const stolenState: { leaseHeld: boolean; lastLeaseOkMonoMs: number } = {
    leaseHeld: true,
    lastLeaseOkMonoMs: 100_000,
  };
  const stolen: Awaited<ReturnType<typeof renewAccountLeaseWithFence>> = await renewAccountLeaseWithFence(
    async () => false,
    stolenState,
    120_000,
    105_000,
  );
  assert.equal(stolenState.leaseHeld, false);
  assert.equal(stolen.renewed, false);
  assert.equal(stolen.expiredLocally, false);
});
