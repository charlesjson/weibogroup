import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { initialNextRunDate, localScheduleClock } from './time.js';

describe('daily summary schedule time', () => {
  test('uses the task time zone rather than the UTC calendar day', () => {
    const beforeMidnightWindow: number = Math.floor(Date.parse('2026-08-01T16:09:00Z') / 1000);
    const atMidnightWindow: number = Math.floor(Date.parse('2026-08-01T16:10:00Z') / 1000);

    assert.deepEqual(localScheduleClock(beforeMidnightWindow, 'Asia/Shanghai'), {
      date: '2026-08-02',
      time: '00:09',
    });
    assert.equal(initialNextRunDate(beforeMidnightWindow, 'Asia/Shanghai', '00:10'), '2026-08-02');
    assert.equal(initialNextRunDate(atMidnightWindow, 'Asia/Shanghai', '00:10'), '2026-08-03');
  });
});
