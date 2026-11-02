import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { superviseChild } from './child-supervisor.js';

test('a crashed service restarts, backoff is capped, and SIGTERM stops the live child', { timeout: 5_000 }, async () => {
  const controller = new AbortController();
  let launches = 0;
  const delays: number[] = [];
  let lastChild: ReturnType<typeof spawn> | undefined;
  await superviseChild({
    signal: controller.signal, initialDelayMs: 1, maxDelayMs: 2,
    onRestart: (ms) => delays.push(ms),
    launch: () => {
      launches++;
      lastChild = spawn(process.execPath, ['-e', launches < 4 ? 'process.exit(1)' : 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      if (launches === 4) lastChild.once('spawn', () => controller.abort('SIGTERM'));
      return lastChild;
    },
  });
  assert.equal(launches, 4);
  assert.deepEqual(delays, [1, 2, 2]);
  assert.equal(lastChild?.signalCode, 'SIGTERM');
});

test('shutdown during restart backoff cancels the pending launch', { timeout: 5_000 }, async () => {
  const controller = new AbortController();
  let launches = 0;
  await superviseChild({
    signal: controller.signal,
    launch: () => { launches++; return spawn(process.execPath, ['-e', 'process.exit(1)'], { stdio: 'ignore' }); },
    onRestart: () => controller.abort('SIGTERM'),
  });
  assert.equal(launches, 1);
});

test('spawn errors are retried without an unhandled error event', { timeout: 5_000 }, async () => {
  const controller = new AbortController();
  let launches = 0;
  await superviseChild({
    signal: controller.signal, initialDelayMs: 1,
    launch: () => {
      launches++;
      return launches === 1 ? spawn('/nonexistent-weibogroup-program', [], { stdio: 'ignore' })
        : spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    },
    onRestart: () => undefined,
  });
  assert.equal(launches, 2);
});
