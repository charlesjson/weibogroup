import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { historyJobDeadlineMs, shouldStopCatchupAt } from './history.js';

describe('collector history helpers', () => {
  test('shouldStopCatchupAt stops when oldest reaches the target', () => {
    assert.equal(shouldStopCatchupAt('5314569717155482', '5314569717155482'), true);
  });

  test('shouldStopCatchupAt stops when oldest passes below the target', () => {
    assert.equal(shouldStopCatchupAt('5314561101013060', '5314569717155482'), true);
  });

  test('shouldStopCatchupAt continues while oldest is still newer than target', () => {
    assert.equal(shouldStopCatchupAt('5315132717533446', '5314569717155482'), false);
  });

  test('shouldStopCatchupAt continues when no target is configured', () => {
    assert.equal(shouldStopCatchupAt('5314561101013060', undefined), false);
  });

  test('shouldStopCatchupAt handles IDs beyond Number.MAX_SAFE_INTEGER', () => {
    assert.equal(shouldStopCatchupAt('9007199254740992', '9007199254740993'), true);
    assert.equal(shouldStopCatchupAt('9007199254740994', '9007199254740993'), false);
  });

  test('historyJobDeadlineMs applies a configured duration to the original start time', () => {
    assert.equal(historyJobDeadlineMs(1_000, 90), 1_090_000);
    assert.equal(historyJobDeadlineMs(1_000, 0), undefined);
    assert.equal(historyJobDeadlineMs(undefined, 90), undefined);
  });
});
