import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pino from 'pino';
import { WorkTiming, detectHostSuspendMs } from './work-timing.js';

test('slow phases emit before completion and clear timers on failure', async () => {
  const records: Array<Record<string, unknown>> = [];
  const log: pino.Logger<never, boolean> = pino(
    {},
    {
      write(line) {
        records.push(JSON.parse(line));
      },
    },
  ).child({ jobId: 1504 });
  const timing: WorkTiming = new WorkTiming(log, 5);
  let fail!: (error: Error) => void;
  const work: Promise<unknown> = timing.measure(
    'persist',
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  const rejected: Promise<void> = assert.rejects(work, /secret/);
  await delay(20);
  assert.equal(records.length, 1);
  assert.equal(records[0].msg, 'collector phase still running');
  assert.equal(records[0].phase, 'persist');
  assert.equal(records[0].jobId, 1504);
  fail(new Error('secret'));
  await rejected;
  timing.finish('threw');
  assert.equal(records[1].failedPhase, 'persist');
  assert.equal(typeof records[1].persistMs, 'number');
  assert.ok(!JSON.stringify(records).includes('secret'));
  await delay(20);
  assert.equal(records.length, 2);
});

test('host suspend detection separates wall-clock sleep from event-loop delay', () => {
  const before: { wallMs: number; monotonicMs: number } = { wallMs: 1_000_000, monotonicMs: 50_000 };

  assert.equal(
    detectHostSuspendMs(
      before,
      {
        wallMs: 1_030_000,
        monotonicMs: 80_000,
      },
      120_000,
    ),
    undefined,
    'equal wall/monotonic delay is not a suspend',
  );

  assert.equal(
    detectHostSuspendMs(
      before,
      {
        wallMs: 1_000_000 + 9 * 60 * 60 * 1000,
        monotonicMs: 65_000,
      },
      120_000,
    ),
    9 * 60 * 60 * 1000 - 15_000,
  );
});
