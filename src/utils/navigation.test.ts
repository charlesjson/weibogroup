/**
 * Unit tests for navigation.ts — sleep and gotoWithRetry stop semantics.
 *   npx tsx --test src/utils/navigation.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { sleep, sleepInterruptibly } from './navigation.js';

describe('sleep', () => {
  test('resolves after roughly the specified duration', async () => {
    const start: number = Date.now();
    await sleep(80);
    const elapsed: number = Date.now() - start;
    assert.ok(elapsed >= 70, `expected >=70ms, got ${elapsed}ms`);
  });

  test('resolves immediately for 0ms', async () => {
    const start: number = Date.now();
    await sleep(0);
    const elapsed: number = Date.now() - start;
    assert.ok(elapsed < 50, `expected <50ms, got ${elapsed}ms`);
  });
});

describe('sleepInterruptibly', () => {
  test('returns true after waiting the full duration', async () => {
    const start: number = Date.now();
    const completed: boolean = await sleepInterruptibly(60, () => false, 10);
    const elapsed: number = Date.now() - start;
    assert.equal(completed, true);
    assert.ok(elapsed >= 50, `expected >=50ms, got ${elapsed}ms`);
  });

  test('returns false when interrupted by shouldStop', async () => {
    let polls: number = 0;
    const start: number = Date.now();
    const completed: boolean = await sleepInterruptibly(
      500,
      () => {
        polls += 1;
        return polls >= 3;
      },
      10,
    );
    const elapsed: number = Date.now() - start;
    assert.equal(completed, false);
    assert.ok(elapsed < 150, `expected <150ms, got ${elapsed}ms`);
  });
});

// gotoWithRetry requires a Playwright Page and is tested via integration /
// manual smoke checks. The shouldStop parameter is exercised by history-crawler's
// SIGINT handler wiring — see src/history-crawler.ts:216.
