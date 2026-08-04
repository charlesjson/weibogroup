import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildAnswerMarkdown,
  buildAnswerText,
  createAnswerPdfBlob,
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

test('answer exports share metadata while PDF uses readable plain text', async () => {
  const markdown: string = buildAnswerMarkdown(document);
  const text: string = buildAnswerText(document);
  assert.match(markdown, /^# 提问 · 总结昨天\n/u);
  assert.match(markdown, /测试回答/u);
  assert.match(text, /^提问 · 总结昨天\n/u);
  assert.doesNotMatch(text, /^\|/mu);
  assert.doesNotMatch(text, /^#/mu);
  const pdf: string = new TextDecoder().decode(await createAnswerPdfBlob(text).arrayBuffer());
  assert.match(pdf, /^%PDF-1\.4/u);
  assert.match(pdf, /6D4B8BD556DE7B54/u); // UTF-16BE hex for “测试回答”.
  assert.doesNotMatch(pdf, /\| Type \|/u);
});

test('PDF wrapping keeps fifty CJK characters inside two width-bounded lines', async () => {
  const pdf: string = new TextDecoder().decode(await createAnswerPdfBlob('中'.repeat(50)).arrayBuffer());
  const firstLine: string = `FEFF${'4E2D'.repeat(49)}`;
  const secondLine: string = 'FEFF4E2D';
  assert.match(pdf, new RegExp(`<${firstLine}> Tj`, 'u'));
  assert.match(pdf, new RegExp(`<${secondLine}> Tj`, 'u'));
});
