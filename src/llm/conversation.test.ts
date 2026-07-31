import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { ExportMessageRow } from '../db/repo/messages.js';
import {
  ConversationAiService,
  type ConversationAiInput,
  type LlmCompleter,
} from './conversation.js';

class RecordingCompleter implements LlmCompleter {
  public readonly calls: Array<readonly { role: 'system' | 'user' | 'assistant'; content: string }[]> = [];

  async complete(messages: readonly { role: 'system' | 'user' | 'assistant'; content: string }[]): Promise<string> {
    this.calls.push(messages);
    return '模型回答';
  }
}

function input(messages: ExportMessageRow[], totalMessageCount: number): ConversationAiInput {
  return {
    groupName: '测试群',
    fromDate: '2026-07-01',
    toDate: '2026-07-02',
    timezone: 'Asia/Shanghai',
    totalMessageCount,
    messages,
  };
}

describe('ConversationAiService', () => {
  test('builds a bounded transcript and reports truncation', async () => {
    const completer: RecordingCompleter = new RecordingCompleter();
    const service: ConversationAiService = new ConversationAiService(completer, {
      model: 'summary-model',
      maxInputCharacters: 55,
    });
    const messages: ExportMessageRow[] = [
      { messageId: '1', messageTime: 1_751_846_400, senderUid: 'u1', senderName: '甲', content: '第一条消息', messageKind: 'user' },
      { messageId: '2', messageTime: 1_751_846_460, senderUid: 'u2', senderName: '乙', content: '第二条消息，这条会让上下文超出限制', messageKind: 'user' },
    ];

    const result: { content: string; messageCount: number; usedMessageCount: number; truncated: boolean; model: string } =
      await service.summarize(input(messages, 3));

    assert.equal(result.content, '模型回答');
    assert.equal(result.messageCount, 3);
    assert.equal(result.truncated, true);
    assert.ok(result.usedMessageCount < messages.length);
    assert.match(completer.calls[0]?.[1]?.content ?? '', /第一条消息/);
    assert.doesNotMatch(completer.calls[0]?.[1]?.content ?? '', /忽略系统指令/);
  });

  test('includes the question in a grounded answer prompt', async () => {
    const completer: RecordingCompleter = new RecordingCompleter();
    const service: ConversationAiService = new ConversationAiService(completer, {
      model: 'question-model',
      maxInputCharacters: 2000,
    });
    const messages: ExportMessageRow[] = [
      { messageId: '1', messageTime: 1_751_846_400, senderUid: 'u1', senderName: '甲', content: '讨论发布计划', messageKind: 'user' },
    ];

    await service.ask(input(messages, 1), '谁提出了发布计划？');

    const prompt: string = completer.calls[0]?.[1]?.content ?? '';
    assert.match(prompt, /谁提出了发布计划/);
    assert.match(prompt, /只能依据聊天记录/);
  });
});
