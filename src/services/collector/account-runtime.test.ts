import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runIndependentWatchdog } from './account-runtime.js';

test('watchdog maintenance keeps running while an acquisition quantum is blocked', async () => {
  let releaseAcquisition!: () => void;
  let acquisitionFinished = false;
  const acquisition = new Promise<void>((resolve) => {
    releaseAcquisition = resolve;
  }).then(() => {
    acquisitionFinished = true;
  });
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
