export type LlmMessageRole = 'system' | 'user' | 'assistant';

export interface LlmChatMessage {
  role: LlmMessageRole;
  content: string;
  tool_calls?: readonly LlmToolCall[];
  /** DeepSeek thinking trace required when continuing a tool-call turn. */
  reasoning_content?: string;
  /** Raw Responses output items that must be replayed for reasoning-model tool turns. */
  responsesOutput?: readonly Record<string, unknown>[];
}

export interface LlmToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface LlmToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface LlmToolResultMessage {
  role: 'tool';
  content: string;
  tool_call_id: string;
}

export type LlmCompletionMessage = LlmChatMessage | LlmToolResultMessage;
export type LlmToolExecutor = (toolCall: LlmToolCall) => Promise<string>;

export interface LlmCompletionResponse {
  content: string;
  toolCalls: LlmToolCall[];
  /** Provider termination reason when the transport exposes one. */
  finishReason?: string;
  /** DeepSeek thinking trace required when continuing a tool-call turn. */
  reasoningContent?: string;
  /** Full Responses output, including reasoning items required on the next turn. */
  responsesOutput?: readonly Record<string, unknown>[];
}
