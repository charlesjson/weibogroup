import assert from 'node:assert/strict';
import test from 'node:test';
import { isRuleCacheExpired } from './matcher-service.js';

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
