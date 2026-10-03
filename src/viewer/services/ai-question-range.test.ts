import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { resolveQuestionHistoryRange } from '../../ai-analysis/ai-question-range.js';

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

  test('resolves N天内 windows ending at the reference day', () => {
    assert.deepEqual(
      resolveQuestionHistoryRange('总结五天内用户tombkeeper发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2026-07-28', to: '2026-08-01' } },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('总结三天内的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2026-07-30', to: '2026-08-01' } },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('总结10天内的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2026-07-23', to: '2026-08-01' } },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('一天内的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2026-08-01', to: '2026-08-01' } },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('总结用户 tombkeeper 近五天的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2026-07-28', to: '2026-08-01' } },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('总结某人近七天发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2026-07-26', to: '2026-08-01' } },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('过去 10 天的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2026-07-23', to: '2026-08-01' } },
    );
  });

  test('resolves N天前 to the single calendar day', () => {
    assert.deepEqual(
      resolveQuestionHistoryRange('总结七天前的群内发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2026-07-25', to: '2026-07-25' } },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('5天前发生了什么', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2026-07-27', to: '2026-07-27' } },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('十一天前的讨论', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2026-07-21', to: '2026-07-21' } },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('二十天前', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2026-07-12', to: '2026-07-12' } },
    );
  });

  test('merges relative windows with other approved days', () => {
    assert.deepEqual(
      resolveQuestionHistoryRange('比较前天和三天内的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2026-07-30', to: '2026-08-01' } },
    );
  });

  test('keeps unbounded or invalid window counts fail-closed or unresolved', () => {
    assert.deepEqual(
      resolveQuestionHistoryRange('总结三十二天前的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'model-resolved' },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('总结最近五天的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2026-07-28', to: '2026-08-01' } },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('总结上次和五天内的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'model-resolved' },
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

  test('keeps only invalid explicit dates fail-closed', () => {
    assert.deepEqual(
      resolveQuestionHistoryRange('总结 2026-02-30 的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'unsupported' },
    );
  });

  test('leaves calendar periods, recent periods, and anaphoric phrases for model resolution', () => {
    assert.deepEqual(
      resolveQuestionHistoryRange('总结上周的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'model-resolved' },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('总结上个月的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'model-resolved' },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('总结那天的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'model-resolved' },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('总结上周和昨天的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'model-resolved' },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('总结上次和 2026-07-31 的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'model-resolved' },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('Summarize last week', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'model-resolved' },
    );
  });

  test('leaves recent-period phrases for model resolution', () => {
    assert.deepEqual(
      resolveQuestionHistoryRange('总结最近几天用户tombkeeper的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'model-resolved' },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('总结前几天和五天内的发言', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'model-resolved' },
    );
  });

  test('leaves other clear natural-language dates available for model resolution', () => {
    assert.deepEqual(
      resolveQuestionHistoryRange('Summarize yesterday', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'model-resolved' },
    );
  });

  test('recognizes undated topical analysis requests that explicitly target the group archive', () => {
    assert.deepEqual(
      resolveQuestionHistoryRange(
        '你能分析一下群里的养生的东西吗，给我总结一下',
        '2026-08-01',
        'Asia/Shanghai',
      ),
      { kind: 'group-archive' },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('帮我梳理群内关于发布计划的讨论', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'group-archive' },
    );
  });

  test('does not broaden dated or ordinary undated questions to the whole group archive', () => {
    assert.deepEqual(
      resolveQuestionHistoryRange('总结今天群里的养生讨论', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'approved', range: { from: '2026-08-01', to: '2026-08-01' } },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('分析一下养生的东西', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'model-resolved' },
    );
    assert.deepEqual(
      resolveQuestionHistoryRange('谁在群里讨论了发布计划？', '2026-08-01', 'Asia/Shanghai'),
      { kind: 'model-resolved' },
    );
  });

  test('keeps common summary and topic-search phrasings on their intended policies', () => {
    const cases: Array<{
      question: string;
      expected: ReturnType<typeof resolveQuestionHistoryRange>;
    }> = [
      {
        question: '总结昨天的发言',
        expected: { kind: 'approved', range: { from: '2026-07-31', to: '2026-07-31' } },
      },
      {
        question: '总结前天的发言',
        expected: { kind: 'approved', range: { from: '2026-07-30', to: '2026-07-30' } },
      },
      {
        question: '总结这两天群内发言',
        expected: { kind: 'approved', range: { from: '2026-07-31', to: '2026-08-01' } },
      },
      {
        question: '总结一下tombkeeper最近的发言',
        expected: { kind: 'model-resolved' },
      },
      { question: '搜索群里的养生话题', expected: { kind: 'group-archive' } },
      { question: '总结群里的养生话题', expected: { kind: 'group-archive' } },
      {
        question: '总结昨天群里的养生话题',
        expected: { kind: 'approved', range: { from: '2026-07-31', to: '2026-07-31' } },
      },
    ];

    for (const { question, expected } of cases) {
      assert.deepEqual(
        resolveQuestionHistoryRange(question, '2026-08-01', 'Asia/Shanghai'),
        expected,
        question,
      );
    }
  });
});
