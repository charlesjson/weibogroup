import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { selectVerificationStartCursor } from './verify-range-cookies.js';

describe('verify-range-cookies', () => {
  test('starts from the oldest known DB message newer than the requested range', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(_sql: string, params: unknown[]) {
        calls.push({ sql: _sql, params });
        return { rows: [{ message_id: 'cursor-above-range' }] };
      },
    };

    const cursor = await selectVerificationStartCursor(pool as any, 'acc', 'group', 1_783_671_999);

    assert.equal(cursor, 'cursor-above-range');
    assert.deepEqual(calls[0]?.params, ['acc', 'group', 1_783_671_999]);
    assert.match(calls[0]?.sql ?? '', /message_time > \$3/);
    assert.doesNotMatch(calls[0]?.sql ?? '', /message_time <= \$3/);
    assert.match(calls[0]?.sql ?? '', /ORDER BY message_time ASC, message_id ASC/);
  });

  test('falls back to the latest API page when no DB message is newer than the range', async () => {
    const pool = {
      async query() {
        return { rows: [] };
      },
    };

    assert.equal(await selectVerificationStartCursor(pool as any, 'acc', 'group', 1), '0');
  });
});
