import assert from 'node:assert/strict';
import { describe, test, mock } from 'node:test';
import {
  dayEndEpoch,
  dayStartEpoch,
  formatZonedMinute,
  formatZonedDateTime,
  rangeBoundaryEpoch,
} from './time.js';

test('bulk date formatting reuses formatters while preserving timezone and DST', () => {
  const Original: Intl.DateTimeFormatConstructor = Intl.DateTimeFormat;
  let constructions: number = 0;
  const spy: test.Mock<
    | Intl.DateTimeFormatConstructor
    | ((
        locales?: Intl.LocalesArgument,
        options?: Intl.DateTimeFormatOptions | undefined,
      ) => Intl.DateTimeFormat)
  > = mock.method(
    Intl,
    'DateTimeFormat',
    function (...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
      constructions += 1;
      return new Original(...args);
    },
  );
  try {
    for (let i: number = 0; i < 100; i++) {
      assert.equal(
        formatZonedDateTime(Date.UTC(2026, 0, 1) / 1000, 'America/New_York'),
        '2025-12-31 19:00:00',
      );
      assert.equal(
        formatZonedDateTime(Date.UTC(2026, 6, 1) / 1000, 'America/New_York'),
        '2026-06-30 20:00:00',
      );
      assert.equal(formatZonedDateTime(Date.UTC(2026, 6, 1) / 1000, 'UTC'), '2026-07-01 00:00:00');
      formatZonedMinute(1783654242 + i, 'America/New_York');
    }
    assert.ok(constructions <= 3, `constructed ${constructions} formatters for 400 values`);
  } finally {
    spy.mock.restore();
  }
});

const TZ = 'Asia/Shanghai' satisfies string; // fixed UTC+8, no DST

function utc(y: number, mo: number, d: number, h: number, mi: number, s: number): number {
  return Date.UTC(y, mo - 1, d, h, mi, s) / 1000;
}

describe('formatZonedMinute', () => {
  test('formats epoch seconds in the requested timezone through minutes', () => {
    const epochSeconds: number = utc(2026, 7, 2, 4, 34, 0);

    assert.equal(formatZonedMinute(epochSeconds, 'Asia/Shanghai'), '2026/07/02 12:34');
    assert.equal(formatZonedMinute(epochSeconds, 'UTC'), '2026/07/02 04:34');
  });
});

describe('rangeBoundaryEpoch', () => {
  test('a bare date keeps the day-start/day-end semantics', () => {
    assert.equal(rangeBoundaryEpoch('2026-06-15', 'start', TZ), utc(2026, 6, 14, 16, 0, 0));
    assert.equal(rangeBoundaryEpoch('2026-06-15', 'end', TZ), utc(2026, 6, 15, 15, 59, 59));
    assert.equal(rangeBoundaryEpoch('2026-06-15', 'start', TZ), dayStartEpoch('2026-06-15', TZ));
    assert.equal(rangeBoundaryEpoch('2026-06-15', 'end', TZ), dayEndEpoch('2026-06-15', TZ));
  });

  test('HH:mm boundaries expand seconds to the widest range', () => {
    assert.equal(rangeBoundaryEpoch('2026-06-15 12:00', 'start', TZ), utc(2026, 6, 15, 4, 0, 0));
    assert.equal(rangeBoundaryEpoch('2026-06-15 13:00', 'end', TZ), utc(2026, 6, 15, 5, 0, 59));
  });

  test('HH:mm:ss boundaries are exact', () => {
    assert.equal(rangeBoundaryEpoch('2026-06-15 12:30:05', 'start', TZ), utc(2026, 6, 15, 4, 30, 5));
    assert.equal(rangeBoundaryEpoch('2026-06-15 12:30:05', 'end', TZ), utc(2026, 6, 15, 4, 30, 5));
  });

  test('accepts a T separator and surrounding whitespace', () => {
    assert.equal(
      rangeBoundaryEpoch('2026-06-15T12:00', 'start', TZ),
      rangeBoundaryEpoch(' 2026-06-15 12:00 ', 'start', TZ),
    );
  });

  test('rejects malformed or out-of-range input', () => {
    for (const bad of [
      '2026-06-15 25:00',
      '2026-06-15 12:60',
      '2026-06-15 12:00:60',
      '2026-13-01',
      '2026-06-32',
      '2026-02-29',
      '2026-02-30',
      '2026-04-31 12:00',
      '2026-06-15 12',
      '15-06-2026',
      'garbage',
      '',
    ]) {
      assert.equal(rangeBoundaryEpoch(bad, 'start', TZ), undefined, bad);
      assert.equal(rangeBoundaryEpoch(bad, 'end', TZ), undefined, bad);
    }
    assert.equal(rangeBoundaryEpoch(undefined, 'start', TZ), undefined);
  });

  test('accepts valid leap days without normalizing them into another month', () => {
    assert.equal(rangeBoundaryEpoch('2024-02-29', 'start', TZ), utc(2024, 2, 28, 16, 0, 0));
    assert.equal(rangeBoundaryEpoch('2024-02-29 23:59:59', 'end', TZ), utc(2024, 2, 29, 15, 59, 59));
  });

  test('day helpers stay date-only so API query params keep rejecting datetimes', () => {
    assert.equal(dayStartEpoch('2026-06-15 12:00', TZ), undefined);
    assert.equal(dayEndEpoch('2026-06-15T12:00', TZ), undefined);
    assert.equal(dayStartEpoch('2026-02-29', TZ), undefined);
    assert.equal(dayEndEpoch('2026-04-31', TZ), undefined);
  });
});
