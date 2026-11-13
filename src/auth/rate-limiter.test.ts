import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryAuthRateLimiter } from './rate-limiter-core.js';

test('memory auth rate limiter enforces windows, reset and expiry', async () => {
  let now = 1_000;
  const limiter = new MemoryAuthRateLimiter(() => now);
  assert.equal((await limiter.consume('login', 2, 10)).allowed, true);
  assert.equal((await limiter.consume('login', 2, 10)).allowed, true);
  const blocked = await limiter.consume('login', 2, 10);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 10);

  await limiter.reset('login');
  assert.equal((await limiter.consume('login', 2, 10)).allowed, true);
  now += 10_000;
  assert.equal((await limiter.consume('login', 2, 10)).allowed, true);
  await limiter.close();
});

test('capacity pressure cannot erase an active authentication limit', async () => {
  let now = 0;
  const limiter = new MemoryAuthRateLimiter(() => now, 2);
  await limiter.consume('protected', 1, 60);
  await limiter.consume('other', 1, 10);
  for (let i = 0; i < 20; i++) assert.equal((await limiter.consume(`new-${i}`, 1, 60)).allowed, false);
  assert.equal((await limiter.consume('protected', 1, 60)).allowed, false);
  now = 10_000;
  assert.equal((await limiter.consume('new', 1, 60)).allowed, true);
  assert.equal((await limiter.consume('protected', 1, 60)).allowed, false);
  now = 60_000;
  assert.equal((await limiter.consume('protected', 1, 60)).allowed, true);
  await limiter.close();
});

test('reset releases capacity without resetting another active window', async () => {
  const limiter = new MemoryAuthRateLimiter(() => 0, 1);
  await limiter.consume('a', 1, 60);
  assert.equal((await limiter.consume('b', 1, 60)).allowed, false);
  await limiter.reset('a');
  assert.equal((await limiter.consume('b', 1, 60)).allowed, true);
  assert.equal((await limiter.consume('b', 1, 60)).allowed, false);
});
