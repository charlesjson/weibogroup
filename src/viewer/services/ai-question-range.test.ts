import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { resolveQuestionHistoryRange } from './ai-question-range.js';

describe('resolveQuestionHistoryRange', () => {
  test('resolves unambiguous Chinese relative days against the selected range end', () => {
    assert.deepEqual(
      resolveQuestionHistoryRange('总结昨天用户 tombkeeper 的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2026-07-31', to: '2026-07-31' } },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('比较前天和今天的讨论', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2026-07-30', to: '2026-08-01' } },
    );
  });

  test('uses calendar-day arithmetic across leap-day, year, and DST boundaries', () => {
    assert.deepEqual(
      resolveQuestionHistoryRange('昨天', '2024-03-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2024-02-29', to: '2024-02-29' } },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('昨日', '2026-01-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2025-12-31', to: '2025-12-31' } },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('昨天', '2026-03-09', 'America/New_York'),
      { kind: 'approved', range: { from: '2026-03-08', to: '2026-03-08' } },
    );
  });

  test('normalizes common explicit date forms and merges their approved range', () => {
    assert.deepEqual(
      resolveQuestionHistoryRange(
        '比较 2026.7.31、2026/08/01 和 2026年8月2日 的发言',
        '2026-08-03',
        'Asia/Shanghai',
      ),
      { kind: 'approved', range: { from: '2026-07-31', to: '2026-08-02' } },
    );
  });

  test('keeps ambiguous or invalid dates fail-closed', () => {
    assert.deepEqual(
      resolveQuestionHistoryRange('总结最近几天的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'unsupported' },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('总结 2026-02-30 的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'unsupported' },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('总结上次和 2026-07-31 之前的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'unsupported' },
    );
  });

  test('leaves other clear natural-language dates available for model resolution', () => {
    assert.deepEqual(
      resolveQuestionHistoryRange('Summarize yesterday', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'model-resolved' },
    );
  });
});
