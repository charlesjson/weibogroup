import type { LlmProvider, LlmReasoningEffort } from './config.js';
import { isRecord } from '../utils/helpers.js';
import { LlmProviderError } from './chat-errors.js';
import { parseLlmTransportProtocol, type LlmTransportProtocol } from './protocol.js';
import type {
  LlmCompletionMessage,
  LlmCompletionResponse,
  LlmToolCall,
  LlmToolDefinition,
} from './chat-types.js';

export interface LlmTransportOptions {
  /** Provider is only used for DeepSeek Responses tool-turn compatibility. */
  provider?: LlmProvider;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  model: string;
  effort?: LlmReasoningEffort;
}

export interface LlmTransport {
  readonly protocol: LlmTransportProtocol;
  readonly endpoint: URL;
  readonly operation: string;
  headers(apiKey?: string): Record<string, string>;
  requestBody(
    messages: readonly LlmCompletionMessage[],
    tools: readonly LlmToolDefinition[],
    maxOutputTokens: number,
  ): Record<string, unknown>;
  parseResponse(body: unknown): LlmCompletionResponse;
}

const PROVIDER_ENDPOINT_SUFFIXES: readonly string[] = [
  '/chat/completions',
  '/responses',
  '/messages',
  '/models',
];

function providerServiceBase(baseUrl: string): { url: URL; path: string } {
  const url: URL = new URL(baseUrl);
  const normalizedPath: string = url.pathname.replace(/\/+$/, '');
  const suffix: string | undefined = PROVIDER_ENDPOINT_SUFFIXES.find((candidate: string): boolean =>
    normalizedPath.endsWith(candidate),
  );
  return {
    url,
    path: suffix ? normalizedPath.slice(0, -suffix.length) : normalizedPath,
  };
}

function providerEndpoint(baseUrl: string, suffix: string): URL {
  const { url, path }: ReturnType<typeof providerServiceBase> = providerServiceBase(baseUrl);
  url.pathname = `${path}/${suffix}`.replace(/^\/+/, '/');
  return url;
}

function chatCompletionsEndpoint(baseUrl: string): URL {
  return providerEndpoint(baseUrl, 'chat/completions');
}

export function modelsEndpoint(baseUrl: string): URL {
  return providerEndpoint(baseUrl, 'models');
}

export function protocolHeaders(protocol: LlmTransportProtocol, apiKey?: string): Record<string, string> {
  const validatedProtocol: LlmTransportProtocol = parseLlmTransportProtocol(protocol, 'protocol');
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (!apiKey) return headers;
  if (validatedProtocol === 'anthropic-messages') {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

function responsesEndpoint(baseUrl: string): URL {
  return providerEndpoint(baseUrl, 'responses');
}

function anthropicMessagesEndpoint(baseUrl: string): URL {
  return providerEndpoint(baseUrl, 'messages');
}

export function normalizeOpenCodeGoModel(model: string): string {
  return model.trim().replace(/^opencode-go\//iu, '');
}

function parseToolCall(value: unknown, index: number): LlmToolCall {
  if (!isRecord(value) || !isRecord(value.function)) {
    throw new LlmProviderError('LLM provider returned an invalid tool call');
  }
  const name: unknown = value.function.name;
  const rawArguments: unknown = value.function.arguments;
  if (typeof name !== 'string' || !name.trim()) {
    throw new LlmProviderError('LLM provider returned a tool call without a function name');
  }
  const argumentsJson: string =
    typeof rawArguments === 'string' ? rawArguments : (JSON.stringify(rawArguments ?? {}) ?? '{}');
  return {
    id: typeof value.id === 'string' && value.id.trim() ? value.id : `tool_call_${index + 1}`,
    type: 'function',
    function: { name: name.trim(), arguments: argumentsJson },
  };
}

function parseStructuredToolArguments(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value ?? {}) ?? '{}';
}

function parseResponsesToolCall(value: Record<string, unknown>, index: number): LlmToolCall {
  const name: unknown = value.name;
  if (typeof name !== 'string' || !name.trim()) {
    throw new LlmProviderError('LLM provider returned a Responses tool call without a function name');
  }
  const callId: unknown = value.call_id ?? value.id;
  return {
    id: typeof callId === 'string' && callId.trim() ? callId : `tool_call_${index + 1}`,
    type: 'function',
    function: {
      name: name.trim(),
      arguments: parseStructuredToolArguments(value.arguments),
    },
  };
}

function parseAnthropicToolCall(value: Record<string, unknown>, index: number): LlmToolCall {
  const name: unknown = value.name;
  if (typeof name !== 'string' || !name.trim()) {
    throw new LlmProviderError('LLM provider returned an Anthropic tool call without a function name');
  }
  const id: unknown = value.id;
  return {
    id: typeof id === 'string' && id.trim() ? id : `tool_call_${index + 1}`,
    type: 'function',
    function: {
      name: name.trim(),
      arguments: parseStructuredToolArguments(value.input),
    },
  };
}

function responsesToolDefinitions(tools: readonly LlmToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map(
    (tool: LlmToolDefinition): Record<string, unknown> => ({
      type: 'function',
      name: tool.function.name,
      description: tool.function.description,
      parameters: tool.function.parameters,
    }),
  );
}

function anthropicToolDefinitions(tools: readonly LlmToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map(
    (tool: LlmToolDefinition): Record<string, unknown> => ({
      name: tool.function.name,
      description: tool.function.description,
      input_schema: tool.function.parameters,
    }),
  );
}

function sanitizeDeepSeekReasoningItem(item: Record<string, unknown>): Record<string, unknown> | undefined {
  const sanitized: Record<string, unknown> = Object.fromEntries(
    Object.entries(item).filter(
      ([key]: [string, unknown]): boolean => key !== 'summary' && key !== 'encrypted_content',
    ),
  );
  return sanitized.content === undefined ? undefined : sanitized;
}

function responsesInput(
  messages: readonly LlmCompletionMessage[],
  omitUnsupportedReasoningItems: boolean = false,
): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: message.content });
      continue;
    }
    if (message.role === 'assistant') {
      if (message.responsesOutput) {
        input.push(
          ...message.responsesOutput.flatMap(
            (item: Record<string, unknown>): Array<Record<string, unknown>> => {
              // DeepSeek's Responses compatibility accepts plain reasoning input,
              // but rejects OpenAI's summary/encrypted reasoning fields. Strip only
              // those fields while retaining a supported plain-text content item;
              // reasoning items that contain no supported content can be omitted.
              if (!omitUnsupportedReasoningItems || item.type !== 'reasoning') return [item];
              const sanitized: Record<string, unknown> | undefined = sanitizeDeepSeekReasoningItem(item);
              return sanitized ? [sanitized] : [];
            },
          ),
        );
        continue;
      }
      if (message.content) {
        input.push({
          role: 'assistant',
          content: [{ type: 'output_text', text: message.content }],
        });
      }
      for (const toolCall of message.tool_calls ?? []) {
        input.push({
          type: 'function_call',
          call_id: toolCall.id,
          name: toolCall.function.name,
          arguments: toolCall.function.arguments,
        });
      }
      continue;
    }
    input.push({
      role: message.role,
      content: [{ type: 'input_text', text: message.content }],
    });
  }
  return input;
}

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: Array<Record<string, unknown>>;
}

function anthropicMessages(messages: readonly LlmCompletionMessage[]): {
  system: string;
  messages: AnthropicMessage[];
} {
  const systemParts: string[] = [];
  const result: AnthropicMessage[] = [];
  const append = (role: AnthropicMessage['role'], blocks: Array<Record<string, unknown>>): void => {
    if (blocks.length === 0) return;
    const previous: AnthropicMessage | undefined = result.at(-1);
    if (previous?.role === role) {
      previous.content.push(...blocks);
      return;
    }
    result.push({ role, content: blocks });
  };

  for (const message of messages) {
    if (message.role === 'tool') {
      append('user', [
        {
          type: 'tool_result',
          tool_use_id: message.tool_call_id,
          content: message.content,
        },
      ]);
      continue;
    }
    if (message.role === 'system') {
      if (message.content) systemParts.push(message.content);
      continue;
    }
    const blocks: Array<Record<string, unknown>> = [];
    if (message.content) blocks.push({ type: 'text', text: message.content });
    if (message.role === 'assistant') {
      for (const toolCall of message.tool_calls ?? []) {
        let input: unknown;
        try {
          input = JSON.parse(toolCall.function.arguments);
        } catch {
          input = {};
        }
        blocks.push({
          type: 'tool_use',
          id: toolCall.id,
          name: toolCall.function.name,
          input,
        });
      }
    }
    append(message.role, blocks);
  }
  return { system: systemParts.join('\n\n'), messages: result };
}

function responseTextBlocks(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((block: unknown): string[] => {
    if (!isRecord(block)) return [];
    return typeof block.text === 'string' ? [block.text] : [];
  });
}

function parseResponsesResponse(body: unknown): LlmCompletionResponse {
  if (!isRecord(body) || !Array.isArray(body.output)) {
    throw new LlmProviderError('LLM provider returned no Responses output');
  }
  const outputItems: Array<Record<string, unknown>> = body.output.filter(isRecord);
  const contentParts: string[] = [];
  const toolCalls: LlmToolCall[] = [];
  for (const item of outputItems) {
    if (item.type === 'message') contentParts.push(...responseTextBlocks(item.content));
    if (item.type === 'function_call') toolCalls.push(parseResponsesToolCall(item, toolCalls.length));
  }
  const fallbackText: string = typeof body.output_text === 'string' ? body.output_text : '';
  const incompleteReason: unknown = isRecord(body.incomplete_details)
    ? body.incomplete_details.reason
    : undefined;
  const finishReason: string | undefined =
    body.status === 'incomplete' && incompleteReason === 'max_output_tokens' ? 'length' : undefined;
  return {
    content: (contentParts.join('') || fallbackText).trim(),
    toolCalls,
    responsesOutput: outputItems,
    ...(finishReason ? { finishReason } : {}),
  };
}

function parseAnthropicResponse(body: unknown): LlmCompletionResponse {
  if (!isRecord(body) || !Array.isArray(body.content)) {
    throw new LlmProviderError('LLM provider returned no Anthropic message content');
  }
  const contentParts: string[] = [];
  const toolCalls: LlmToolCall[] = [];
  for (const item of body.content) {
    if (!isRecord(item)) continue;
    if (item.type === 'text' && typeof item.text === 'string') contentParts.push(item.text);
    if (item.type === 'tool_use') toolCalls.push(parseAnthropicToolCall(item, toolCalls.length));
  }
  const finishReason: string | undefined = body.stop_reason === 'max_tokens' ? 'length' : undefined;
  return {
    content: contentParts.join('').trim(),
    toolCalls,
    ...(finishReason ? { finishReason } : {}),
  };
}

function parseChatResponse(body: unknown): LlmCompletionResponse {
  if (!isRecord(body) || !Array.isArray(body.choices) || body.choices.length === 0) {
    throw new LlmProviderError('LLM provider returned no chat choices');
  }
  const firstChoice: unknown = body.choices[0];
  const message: unknown = isRecord(firstChoice) ? firstChoice.message : undefined;
  if (!isRecord(message)) {
    throw new LlmProviderError('LLM provider returned no chat message');
  }
  const content: string = typeof message.content === 'string' ? message.content.trim() : '';
  const reasoningContent: string | undefined =
    typeof message.reasoning_content === 'string' && message.reasoning_content.trim()
      ? message.reasoning_content
      : undefined;
  const finishReason: string | undefined =
    isRecord(firstChoice) && typeof firstChoice.finish_reason === 'string'
      ? firstChoice.finish_reason
      : undefined;
  const rawToolCalls: unknown = message.tool_calls;
  const toolCalls: LlmToolCall[] = Array.isArray(rawToolCalls)
    ? rawToolCalls.map((toolCall: unknown, index: number): LlmToolCall => parseToolCall(toolCall, index))
    : [];
  return {
    content,
    toolCalls,
    ...(finishReason ? { finishReason } : {}),
    ...(reasoningContent ? { reasoningContent } : {}),
  };
}

function transportEndpoint(protocol: LlmTransportProtocol, baseUrl: string): URL {
  return protocol === 'responses'
    ? responsesEndpoint(baseUrl)
    : protocol === 'anthropic-messages'
      ? anthropicMessagesEndpoint(baseUrl)
      : chatCompletionsEndpoint(baseUrl);
}

function transportOperation(protocol: LlmTransportProtocol): string {
  return protocol === 'responses'
    ? 'Responses completion'
    : protocol === 'anthropic-messages'
      ? 'Anthropic message completion'
      : 'chat completion';
}

export function createLlmTransport(options: LlmTransportOptions): LlmTransport {
  const protocol: LlmTransportProtocol = parseLlmTransportProtocol(options.protocol, 'protocol');
  return {
    protocol,
    endpoint: transportEndpoint(protocol, options.baseUrl),
    operation: transportOperation(protocol),
    headers(apiKey?: string): Record<string, string> {
      return protocolHeaders(protocol, apiKey);
    },
    requestBody(
      messages: readonly LlmCompletionMessage[],
      tools: readonly LlmToolDefinition[],
      maxOutputTokens: number,
    ): Record<string, unknown> {
      // Keep model normalization at request time so callers that reuse and
      // mutate their options object retain the previous client behavior.
      const model: string = normalizeOpenCodeGoModel(options.model);
      if (protocol === 'responses') {
        return {
          model,
          input: responsesInput(messages, options.provider === 'deepseek'),
          max_output_tokens: maxOutputTokens,
          ...(options.effort ? { reasoning: { effort: options.effort } } : {}),
          ...(tools.length > 0 ? { tools: responsesToolDefinitions(tools) } : {}),
        };
      }
      if (protocol === 'anthropic-messages') {
        const converted: ReturnType<typeof anthropicMessages> = anthropicMessages(messages);
        return {
          model,
          ...(converted.system ? { system: converted.system } : {}),
          messages: converted.messages,
          max_tokens: maxOutputTokens,
          temperature: 0.2,
          ...(tools.length > 0 ? { tools: anthropicToolDefinitions(tools) } : {}),
        };
      }
      return {
        model,
        messages,
        temperature: 0.2,
        max_tokens: maxOutputTokens,
        ...(tools.length > 0 ? { tools, tool_choice: 'auto' } : {}),
      };
    },
    parseResponse(body: unknown): LlmCompletionResponse {
      if (protocol === 'responses') return parseResponsesResponse(body);
      if (protocol === 'anthropic-messages') return parseAnthropicResponse(body);
      return parseChatResponse(body);
    },
  };
}
