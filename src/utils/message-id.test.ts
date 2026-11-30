/**
 * Unit tests for message-id.ts — comparison, aggregation, sorting.
 *   npx tsx --test src/utils/message-id.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { compareMessageId, minMessageId } from './message-id.js';

// ── compareMessageId ──────────────────────────────────────────────────────────

describe('compareMessageId', () => {
  test('returns negative when a < b (string)', () => {
    assert.ok(compareMessageId('100', '200') < 0);
  });

  test('returns positive when a > b (string)', () => {
    assert.ok(compareMessageId('500', '100') > 0);
  });

  test('returns 0 when a == b (string)', () => {
    assert.equal(compareMessageId('999', '999'), 0);
  });

  test('accepts number inputs', () => {
    assert.ok(compareMessageId(100, 200) < 0);
    assert.ok(compareMessageId(500, 100) > 0);
    assert.equal(compareMessageId(42, 42), 0);
  });

  test('accepts mixed string and number', () => {
    assert.ok(compareMessageId('100', 200) < 0);
    assert.ok(compareMessageId(500, '100') > 0);
  });

  test('handles IDs exceeding MAX_SAFE_INTEGER', () => {
    const bigA = '9007199254740993' satisfies string; // > Number.MAX_SAFE_INTEGER
    const bigB = '9007199254740999' satisfies string;
    assert.ok(compareMessageId(bigA, bigB) < 0);
    assert.ok(compareMessageId(bigB, bigA) > 0);
    assert.equal(compareMessageId(bigA, bigA), 0);
  });

  test('handles very large IDs (28+ digits)', () => {
    const a = '4761715839862414123456789012' satisfies string;
    const b = '4761715839862414123456789013' satisfies string;
    assert.ok(compareMessageId(a, b) < 0);
  });

  test('handles zero', () => {
    assert.ok(compareMessageId('0', '1') < 0);
    assert.equal(compareMessageId('0', '0'), 0);
  });

  test('number 0 vs numeric string "0" are equal', () => {
    assert.equal(compareMessageId(0, '0'), 0);
  });

  test('falls back to lexical ordering for non-numeric IDs', () => {
    assert.ok(compareMessageId('300a', '300b') < 0);
    assert.ok(compareMessageId('300b', '300a') > 0);
  });

  test('numeric IDs sort before non-numeric IDs', () => {
    assert.ok(compareMessageId('300', '300b') < 0);
    assert.ok(compareMessageId('300b', '300') > 0);
  });
});

// ── minMessageId ─────────────────────────────────────────────────────────────

describe('minMessageId', () => {
  test('returns smallest ID from unsorted array', () => {
    assert.equal(minMessageId(['300', '100', '500', '200']), '100');
  });

  test('returns single element', () => {
    assert.equal(minMessageId(['42']), '42');
  });

  test('returns undefined for empty array', () => {
    assert.equal(minMessageId([]), undefined);
  });

  test('handles number inputs', () => {
    assert.equal(minMessageId([300, 100, 500]), '100');
  });

  test('handles mixed types', () => {
    assert.equal(minMessageId(['300', 100, '50']), '50');
  });

  test('handles large IDs', () => {
    const ids: string[] = ['9007199254740999', '9007199254740993', '9007199254740995'];
    assert.equal(minMessageId(ids), '9007199254740993');
  });
});
