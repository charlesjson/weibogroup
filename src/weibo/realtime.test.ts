import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { computeRealtimeBackoffMs, isDnsResolutionError, isNavigationTimeoutError, shouldRecoverRealtimePage } from './realtime.js';

describe('realtime error helpers', () => {
  test('detects DNS resolution failures', () => {
    assert.equal(isDnsResolutionError(new Error('page.reload: net::ERR_NAME_NOT_RESOLVED')), true);
    assert.equal(isDnsResolutionError(new Error('page.reload: Timeout 30000ms exceeded')), false);
  });

  test('detects domcontentloaded navigation timeouts', () => {
    assert.equal(isNavigationTimeoutError(new Error('Timeout 30000ms exceeded\nwaiting for navigation until "domcontentloaded"')), true);
    assert.equal(isNavigationTimeoutError(new Error('Timeout 30000ms exceeded')), false);
  });
});

describe('computeRealtimeBackoffMs', () => {
  test('uses exponential backoff for ordinary failures', () => {
    assert.equal(computeRealtimeBackoffMs(1, new Error('Failed to fetch')), 3000);
    assert.equal(computeRealtimeBackoffMs(2, new Error('Failed to fetch')), 6000);
    assert.equal(computeRealtimeBackoffMs(5, new Error('Failed to fetch')), 48000);
    assert.equal(computeRealtimeBackoffMs(8, new Error('Failed to fetch')), 48000);
  });

  test('enforces a longer floor for DNS failures', () => {
    assert.equal(computeRealtimeBackoffMs(1, new Error('net::ERR_NAME_NOT_RESOLVED')), 30000);
    assert.equal(computeRealtimeBackoffMs(5, new Error('net::ERR_NAME_NOT_RESOLVED')), 48000);
  });
});

describe('shouldRecoverRealtimePage', () => {
  test('requires at least three consecutive failures', () => {
    assert.equal(shouldRecoverRealtimePage(2, 0, 500_000), false);
    assert.equal(shouldRecoverRealtimePage(3, 0, 500_000), true);
  });

  test('honors recovery cooldown', () => {
    const lastRecoveryAt = 200_000;
    assert.equal(shouldRecoverRealtimePage(4, lastRecoveryAt, 250_000), false);
    assert.equal(shouldRecoverRealtimePage(4, lastRecoveryAt, 321_000), true);
  });
});
