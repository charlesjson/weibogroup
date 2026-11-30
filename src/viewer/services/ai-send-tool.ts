import { LlmToolAbortError, type LlmToolDefinition } from '../../llm/chat-client.js';
import {
  AI_WRITE_RESULT_UNCERTAIN,
  AI_WRITE_RESULT_UNCERTAIN_MESSAGE,
} from '../../db/repo/ai-analysis-jobs.js';
import type { ConversationAiTool } from '../../llm/conversation.js';
import type { WeiboClientContext } from './weibo/client.js';
import { sendGroupTextMessage } from '../../viewer/services/weibo/client.js';
import { MAX_MESSAGE_CONTENT_LENGTH } from '../../types.js';

export type ConversationMessageSender = typeof sendGroupTextMessage;

function toolResultText(json: unknown): string {
  return JSON.stringify(json);
}

/**
 * LLM conversation tool: send a text message to the group currently being
 * analyzed. The account/group are fixed by the server (the analyzed group),
 * so the model can never target another group.
 */
export function createConversationSendTool(
  context: WeiboClientContext,
  scope: { accountId: string; groupId: string; ownerUserId: string },
  beforeSend: () => Promise<boolean>,
  sendMessage: ConversationMessageSender = sendGroupTextMessage,
): ConversationAiTool {
  const definition: LlmToolDefinition = {
    type: 'function',
    function: {
      name: 'send_chat_message',
      description:
        '向当前正在分析的群组发送一条文本消息。账号和群组由服务端固定，不能由模型指定。' +
        '仅在用户明确要求发送消息时调用；内容必须是用户要发送的原文，不得自行编造或改写。' +
        `消息长度不能超过 ${MAX_MESSAGE_CONTENT_LENGTH} 个字符。发送成功后群内其他成员会立即看到该消息。`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['content'],
        properties: {
          content: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_MESSAGE_CONTENT_LENGTH,
            description: '要发送的完整消息文本，保留用户原文。',
          },
        },
      },
    },
  };

  return {
    definition,
    execute: async (argumentsJson: string): Promise<string> => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(argumentsJson);
      } catch {
        throw new Error('tool arguments must be valid JSON');
      }
      if (typeof parsed !== 'object' || parsed === null) throw new Error('tool arguments must be an object');
      const record = parsed as Record<string, unknown>;
      const content: string = typeof record.content === 'string' ? record.content.trim() : '';
      if (!content) throw new Error('content must be a non-empty string');
      if (content.length > MAX_MESSAGE_CONTENT_LENGTH) {
        throw new Error(`content exceeds the ${MAX_MESSAGE_CONTENT_LENGTH} character limit`);
      }
      // The account must belong to the requesting user; getAccount with owner
      // returns undefined otherwise and the send is refused.
      const account: Record<string, unknown> | undefined = await context.db.accounts.getAccount(
        scope.accountId,
        scope.ownerUserId,
      );
      if (!account) throw new Error('account is not owned by the current user');
      if (!(await beforeSend())) {
        throw new LlmToolAbortError('AI job no longer owns the write lease', 'AI_JOB_LEASE_LOST');
      }
      try {
        const event: Awaited<ReturnType<typeof sendMessage>> = await sendMessage(
          context,
          scope.accountId,
          scope.groupId,
          content,
        );
        return toolResultText({ ok: true, event });
      } catch {
        // The server may have accepted the message before its acknowledgement
        // was lost. Do not let the model retry it as an ordinary tool error.
        throw new LlmToolAbortError(AI_WRITE_RESULT_UNCERTAIN_MESSAGE, AI_WRITE_RESULT_UNCERTAIN);
      }
    },
  };
}
