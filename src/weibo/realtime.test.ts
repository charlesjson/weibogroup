import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeRealtimeBackoffMs,
  computeRealtimeConnectRequestTimeoutMs,
  isBayeuxRequestTimeoutError,
  isDnsResolutionError,
  isNavigationTimeoutError,
  runRealtimeListener,
  shouldRecoverRealtimePage,
} from './realtime.js';

describe('realtime error helpers', () => {
  test('reports listener failures to the account governor boundary', async () => {
    let stopped: boolean = false;
    const failures: unknown[] = [];
    const page: { isClosed: () => boolean; evaluate: () => Promise<never> } = {
      isClosed: () => false,
      evaluate: async () => {
        throw new Error('login required');
      },
    };

    await runRealtimeListener(page as never, {
      userId: 'user-1',
      connectTimeoutMs: 1000,
      shouldStop: () => stopped,
      onGroupEvent: () => undefined,
      onFailure: (error) => {
        failures.push(error);
        stopped = true;
      },
    });

    assert.equal(failures.length, 1);
    assert.match(String(failures[0]), /login required/);
  });

  test('detects DNS resolution failures', () => {
    assert.equal(isDnsResolutionError(new Error('page.reload: net::ERR_NAME_NOT_RESOLVED')), true);
    assert.equal(isDnsResolutionError(new Error('page.reload: Timeout 30000ms exceeded')), false);
  });

  test('detects domcontentloaded navigation timeouts', () => {
    assert.equal(
      isNavigationTimeoutError(
        new Error('Timeout 30000ms exceeded\nwaiting for navigation until "domcontentloaded"'),
      ),
      true,
    );
    assert.equal(isNavigationTimeoutError(new Error('Timeout 30000ms exceeded')), false);
  });

  test('detects Bayeux request timeouts', () => {
    assert.equal(
      isBayeuxRequestTimeoutError(
        new Error('Bayeux request timed out after 65000ms for https://web.im.weibo.com/im/connect'),
      ),
      true,
    );
    assert.equal(isBayeuxRequestTimeoutError(new Error('Failed to fetch')), false);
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

describe('computeRealtimeConnectRequestTimeoutMs', () => {
  test('waits longer than the default Bayeux long-poll advice', () => {
    assert.equal(computeRealtimeConnectRequestTimeoutMs(30_000), 65_000);
  });

  test('keeps larger configured timeouts', () => {
    assert.equal(computeRealtimeConnectRequestTimeoutMs(90_000), 90_000);
  });

  test('uses server advice when provided', () => {
    assert.equal(computeRealtimeConnectRequestTimeoutMs(30_000, 120_000), 125_000);
  });

  test('falls back to the default advice for invalid values', () => {
    assert.equal(computeRealtimeConnectRequestTimeoutMs(30_000, 0), 65_000);
  });
});

describe('shouldRecoverRealtimePage', () => {
  test('requires at least three consecutive failures', () => {
    assert.equal(shouldRecoverRealtimePage(2, 0, 500_000), false);
    assert.equal(shouldRecoverRealtimePage(3, 0, 500_000), true);
  });

  test('honors recovery cooldown', () => {
    const lastRecoveryAt = 200_000 satisfies number;
    assert.equal(shouldRecoverRealtimePage(4, lastRecoveryAt, 250_000), false);
    assert.equal(shouldRecoverRealtimePage(4, lastRecoveryAt, 321_000), true);
  });
});
