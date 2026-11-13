import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildAnswerMarkdown,
  type AnswerExportDocument,
} from '../frontend/src/utils/answer-export.js';

const document: AnswerExportDocument = {
  title: '提问 · 总结昨天',
  kind: '提问',
  question: '总结昨天群内发言',
  range: '2026-08-03',
  status: '已完成',
  model: 'test-model',
  createdAt: '2026-08-04 10:00',
  finishedAt: '2026-08-04 10:01',
  answer: '核心讨论话题\n测试回答',
};

test('Markdown answer export retains the question, metadata and content', () => {
  const markdown: string = buildAnswerMarkdown(document);
  assert.match(markdown, /^# 提问 · 总结昨天\n/u);
  assert.match(markdown, /测试回答/u);
  assert.match(markdown, /总结昨天群内发言/u);
  assert.match(markdown, /test-model/u);
});
