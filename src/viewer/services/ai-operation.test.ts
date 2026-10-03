import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConversationPromptOperation } from '../../ai-analysis/ai-operation.js';

test('resolves report-style ask operations consistently', () => {
  assert.equal(resolveConversationPromptOperation('summary', undefined, '2026-08-13', 'UTC'), 'summary');
  assert.equal(resolveConversationPromptOperation('ask', '总结昨天群内发言', '2026-08-13', 'UTC'), 'summary');
  assert.equal(resolveConversationPromptOperation('ask', '总结昨天用户甲发言', '2026-08-13', 'UTC'), 'ask');
  assert.equal(resolveConversationPromptOperation('ask', '谁发布了计划？', '2026-08-13', 'UTC'), 'ask');
});
