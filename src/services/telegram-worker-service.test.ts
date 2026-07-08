import assert from 'node:assert/strict';
import test from 'node:test';
import { settleWithin } from './telegram-worker-service.js';

test('settleWithin reports fulfilled and rejected promises', async () => {
  assert.deepEqual(await settleWithin(Promise.resolve('ok'), 100), { status: 'fulfilled', value: 'ok' });
  const failure = new Error('failed');
  assert.deepEqual(await settleWithin(Promise.reject(failure), 100), { status: 'rejected', reason: failure });
});

test('settleWithin bounds a stalled operation', async () => {
  const result = await settleWithin(new Promise<never>(() => undefined), 5);
  assert.deepEqual(result, { status: 'timeout' });
});
