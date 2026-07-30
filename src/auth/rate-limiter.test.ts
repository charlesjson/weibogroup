import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryAuthRateLimiter } from './rate-limiter.js';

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
