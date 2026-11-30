import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLatestTask } from '../frontend/src/utils/latest-task.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('scope changes abort old reads and prevent stale results or loading state', async () => {
  const first = deferred<string>();
  const second = deferred<string>();
  let calls: number = 0;
  const signals: AbortSignal[] = [];
  const values: string[] = [];
  const busy: boolean[] = [];
  const task: { run: () => Promise<void>; refresh: () => Promise<void>; cancel: () => void } =
    createLatestTask({
      load: (signal) => {
        signals.push(signal);
        return ++calls === 1 ? first.promise : second.promise;
      },
      commit: (value) => values.push(value),
      error: () => assert.fail('unexpected error'),
      pending: (value) => busy.push(value),
    });
  const a: Promise<void> = task.run();
  const b: Promise<void> = task.run();
  assert.equal(signals[0].aborted, true);
  second.resolve('current');
  await b;
  first.resolve('obsolete');
  await a;
  assert.deepEqual(values, ['current']);
  assert.equal(busy.at(-1), false);
});

test('refresh events coalesce into one trailing read and cancellation prevents commits', async () => {
  const first = deferred<number>();
  const second = deferred<number>();
  let calls: number = 0;
  const values: number[] = [];
  const task: { run: () => Promise<void>; refresh: () => Promise<void>; cancel: () => void } =
    createLatestTask({
      load: () => (++calls === 1 ? first.promise : second.promise),
      commit: (value) => values.push(value),
      error: () => assert.fail('unexpected error'),
    });
  const pending: Promise<void> = task.run();
  for (let i: number = 0; i < 10; i++) void task.refresh();
  assert.equal(calls, 1);
  first.resolve(1);
  await pending;
  assert.equal(calls, 2);
  assert.deepEqual(values, [1]);
  task.cancel();
  second.resolve(2);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(values, [1]);
});

test('a synchronous loader failure does not leave refresh permanently busy', async () => {
  let calls: number = 0;
  const values: number[] = [];
  const task: { run: () => Promise<void>; refresh: () => Promise<void>; cancel: () => void } =
    createLatestTask({
      load: () => {
        if (++calls === 1) throw new Error('invalid scope');
        return Promise.resolve(2);
      },
      commit: (value) => values.push(value),
      error: () => {},
    });
  await task.run();
  await task.refresh();
  assert.equal(calls, 2);
  assert.deepEqual(values, [2]);
});
