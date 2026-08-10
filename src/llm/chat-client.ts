import {
  DEFAULT_LLM_MAX_RESPONSE_BYTES,
  DEFAULT_LLM_REQUEST_TIMEOUT_MS,
  type LlmReasoningEffort,
} from '../config.js';
import type { LlmProvider } from '../config.js';
import { boundedFetch, BoundedFetchError } from '../http/bounded-fetch.js';
import { isRecord } from '../utils/helpers.js';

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

export const MAX_LLM_TOOL_CALLS: number = 64;
const PARTIAL_EVIDENCE_NOTICE: string = '工具调用已达到安全保护上限，以下回答仅基于已获取的部分证据；证据不足时请明确说明。';
const GENEROUS_REQUEST_TIMEOUT_MS: number = 300_000;
const DEFAULT_WAIT_MAX_RETRIES: number = 10;

export interface OpenAiChatClientOptions {
  /** Selects the provider-specific wire protocol when a provider has more than one API. */
  provider?: LlmProvider;
  /** Explicit protocol override, primarily useful for provider adapters and tests. */
  protocol?: LlmTransportProtocol;
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Responses API reasoning intensity; ignored by chat/messages transports. */
  effort?: LlmReasoningEffort;
  maxOutputTokens: number;
  /** Guardrail for model-directed tool loops; defaults to four for generic callers. */
  maxToolRounds?: number;
  /** Guardrail across all rounds, including calls returned together in one provider response. */
  maxToolCallsTotal?: number;
  /** End-to-end wall-clock guardrail for tool loops; when set without count limits, time is the terminal condition. */
  maxToolLoopDurationMs?: number;
  /** Maximum time spent waiting for headers or reading the response body. */
  requestTimeoutMs?: number | null;
  /** Maximum response body size accepted from the provider. */
  maxResponseBytes?: number;
  /** Keep waiting/retrying chat completions until the provider returns an explicit HTTP error. */
  waitForProviderResponse?: boolean;
  /** Maximum retry attempts when waitForProviderResponse is true; defaults to 10. */
  maxRetries?: number;
  /** Delay between open-ended provider retries. */
  retryDelayMs?: number;
  fetch?: typeof fetch;
}

export interface ListLlmModelsOptions {
  provider?: LlmProvider;
  baseUrl: string;
  apiKey: string;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  fetch?: typeof fetch;
}

export type LlmProviderErrorCode =
  | 'LLM_PROVIDER_ERROR'
  | 'LLM_PROVIDER_TIMEOUT'
  | 'LLM_PROVIDER_RESPONSE_TOO_LARGE'
  | 'LLM_PROVIDER_REQUEST_FAILED'
  | 'LLM_PROVIDER_RESPONSE_READ_FAILED'
  | 'LLM_PROVIDER_OUTPUT_TRUNCATED';

export type LlmTransportProtocol = 'chat-completions' | 'responses' | 'anthropic-messages';

export class LlmProviderError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
    readonly code: LlmProviderErrorCode = 'LLM_PROVIDER_ERROR',
  ) {
    super(message);
    this.name = 'LlmProviderError';
  }
}

export type LlmTransportErrorCode =
  | 'LLM_PROVIDER_TIMEOUT'
  | 'LLM_PROVIDER_RESPONSE_TOO_LARGE'
  | 'LLM_PROVIDER_REQUEST_FAILED'
  | 'LLM_PROVIDER_RESPONSE_READ_FAILED'
  | 'LLM_PROVIDER_OUTPUT_TRUNCATED';

export function llmTransportErrorCode(error: unknown): LlmTransportErrorCode | undefined {
  if (!(error instanceof LlmProviderError)) return undefined;
  return error.code === 'LLM_PROVIDER_TIMEOUT'
    || error.code === 'LLM_PROVIDER_RESPONSE_TOO_LARGE'
    || error.code === 'LLM_PROVIDER_REQUEST_FAILED'
    || error.code === 'LLM_PROVIDER_RESPONSE_READ_FAILED'
    || error.code === 'LLM_PROVIDER_OUTPUT_TRUNCATED'
    ? error.code
    : undefined;
}

const PROVIDER_ENDPOINT_SUFFIXES: readonly string[] = ['/chat/completions', '/responses', '/messages', '/models'];

function providerServiceBase(baseUrl: string): { url: URL; path: string } {
  const url: URL = new URL(baseUrl);
  const normalizedPath: string = url.pathname.replace(/\/+$/, '');
  const suffix: string | undefined = PROVIDER_ENDPOINT_SUFFIXES.find(
    (candidate: string): boolean => normalizedPath.endsWith(candidate),
  );
  return {
    url,
    path: suffix ? normalizedPath.slice(0, -suffix.length) : normalizedPath,
  };
}

function providerEndpoint(baseUrl: string, suffix: string): URL {
  const { url, path } = providerServiceBase(baseUrl);
  url.pathname = `${path}/${suffix}`.replace(/^\/+/, '/');
  return url;
}

function chatCompletionsEndpoint(baseUrl: string): URL {
  return providerEndpoint(baseUrl, 'chat/completions');
}

function modelsEndpoint(baseUrl: string): URL {
  return providerEndpoint(baseUrl, 'models');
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

export function resolveLlmTransportProtocol(
  provider: LlmProvider | undefined,
  model: string,
): LlmTransportProtocol {
  const modelId: string = normalizeOpenCodeGoModel(model).toLocaleLowerCase();
  // OpenAI's native client protocol is Responses.  DeepSeek exposes the
  // Responses-compatible wire format for V4 Flash, while V4 Pro remains on
  // the existing Chat Completions transport.
  if (provider === 'openai') return 'responses';
  if (provider === 'deepseek' && modelId === 'deepseek-v4-flash') return 'responses';
  if (provider !== 'opencodego') return 'chat-completions';
  if (modelId === 'gpt-5.6-luna') return 'responses';
  if (modelId.startsWith('minimax-') || modelId.startsWith('qwen')) return 'anthropic-messages';
  return 'chat-completions';
}

function providerErrorDetail(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}

function boundedFetchFailure(error: unknown, operation: string): LlmProviderError {
  if (error instanceof BoundedFetchError) {
    if (error.kind === 'timeout') {
      return new LlmProviderError(
        `LLM ${operation} timed out`,
        error.status,
        'LLM_PROVIDER_TIMEOUT',
      );
    }
    if (error.kind === 'response_too_large') {
      return new LlmProviderError(
        `LLM ${operation} response exceeded ${error.limit ?? 'the configured'} byte limit`,
        error.status,
        'LLM_PROVIDER_RESPONSE_TOO_LARGE',
      );
    }
    if (error.kind === 'request_failed') {
      return new LlmProviderError(
        `LLM ${operation} request failed before a response was received`,
        undefined,
        'LLM_PROVIDER_REQUEST_FAILED',
      );
    }
    return new LlmProviderError(
      `LLM ${operation} response could not be read`,
      error.status,
      'LLM_PROVIDER_RESPONSE_READ_FAILED',
    );
  }
  const message: string = error instanceof Error ? error.message : String(error);
  return new LlmProviderError(`LLM ${operation} request failed: ${message}`);
}

function hasExplicitHttpError(error: unknown): boolean {
  return error instanceof LlmProviderError
    && typeof error.statusCode === 'number'
    && error.statusCode >= 400;
}

function canRetryWithoutHttpError(error: unknown): boolean {
  if (hasExplicitHttpError(error)) return false;
  if (!(error instanceof LlmProviderError)) return true;
  return error.code === 'LLM_PROVIDER_TIMEOUT'
    || error.code === 'LLM_PROVIDER_REQUEST_FAILED'
    || error.code === 'LLM_PROVIDER_RESPONSE_READ_FAILED';
}

function retryDelay(delayMs: number): Promise<void> {
  if (delayMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => setTimeout(resolve, delayMs));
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
  const argumentsJson: string = typeof rawArguments === 'string'
    ? rawArguments
    : JSON.stringify(rawArguments ?? {}) ?? '{}';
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
  return tools.map((tool: LlmToolDefinition): Record<string, unknown> => ({
    type: 'function',
    name: tool.function.name,
    description: tool.function.description,
    parameters: tool.function.parameters,
  }));
}

function anthropicToolDefinitions(tools: readonly LlmToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map((tool: LlmToolDefinition): Record<string, unknown> => ({
    name: tool.function.name,
    description: tool.function.description,
    input_schema: tool.function.parameters,
  }));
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
        input.push(...message.responsesOutput.filter((item: Record<string, unknown>): boolean => {
          // DeepSeek's Responses compatibility accepts plain reasoning input,
          // but rejects OpenAI's summary/encrypted reasoning fields. Omitting
          // those output items leaves the function call/output pair intact and
          // keeps the existing raw replay behavior for OpenCode Go.
          if (!omitUnsupportedReasoningItems || item.type !== 'reasoning') return true;
          return !('summary' in item || 'encrypted_content' in item);
        }));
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
      append('user', [{
        type: 'tool_result',
        tool_use_id: message.tool_call_id,
        content: message.content,
      }]);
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
  const finishReason: string | undefined = body.status === 'incomplete'
    && incompleteReason === 'max_output_tokens'
    ? 'length'
    : undefined;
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
  const finishReason: string | undefined = body.stop_reason === 'max_tokens'
    ? 'length'
    : undefined;
  return {
    content: contentParts.join('').trim(),
    toolCalls,
    ...(finishReason ? { finishReason } : {}),
  };
}

export async function listOpenAiCompatibleModels(options: ListLlmModelsOptions): Promise<string[]> {
  let response: Response;
  let text: string;
  try {
    ({ response, responseText: text } = await boundedFetch(
      modelsEndpoint(options.baseUrl),
      {
        method: 'GET',
        headers: { authorization: `Bearer ${options.apiKey}` },
      },
      {
        timeoutMs: options.requestTimeoutMs ?? DEFAULT_LLM_REQUEST_TIMEOUT_MS,
        maxResponseBytes: options.maxResponseBytes ?? DEFAULT_LLM_MAX_RESPONSE_BYTES,
        fetch: options.fetch,
      },
    ));
  } catch (error: unknown) {
    throw boundedFetchFailure(error, 'model listing');
  }
  if (!response.ok) {
    throw new LlmProviderError(`LLM model listing returned HTTP ${response.status}`, response.status);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new LlmProviderError('LLM model listing returned invalid JSON');
  }
  if (!isRecord(body) || !Array.isArray(body.data)) {
    throw new LlmProviderError('LLM model listing returned no models');
  }
  const modelIds: string[] = [];
  const seen: Set<string> = new Set<string>();
  for (const item of body.data) {
    const id: unknown = isRecord(item) ? item.id : undefined;
    if (typeof id !== 'string') continue;
    const model: string = id.trim();
    if (!model || model.length > 200 || seen.has(model)) continue;
    seen.add(model);
    modelIds.push(model);
    if (modelIds.length >= 100) break;
  }
  if (modelIds.length === 0) throw new LlmProviderError('LLM model listing returned no usable models');
  return modelIds.sort((left: string, right: string): number => left.localeCompare(right));
}

export class OpenAiChatClient {
  private readonly endpoint: URL;
  private readonly protocol: LlmTransportProtocol;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: OpenAiChatClientOptions) {
    this.protocol = options.protocol ?? resolveLlmTransportProtocol(options.provider, options.model);
    this.endpoint = this.protocol === 'responses'
      ? responsesEndpoint(options.baseUrl)
      : this.protocol === 'anthropic-messages'
        ? anthropicMessagesEndpoint(options.baseUrl)
        : chatCompletionsEndpoint(options.baseUrl);
    this.fetchFn = options.fetch ?? globalThis.fetch;
  }

  async complete(messages: readonly LlmChatMessage[], maxOutputTokens?: number): Promise<string> {
    const response: LlmCompletionResponse = await this.request(messages, [], maxOutputTokens);
    if (response.toolCalls.length > 0) {
      throw new LlmProviderError('LLM provider requested tools but tool calling was not enabled');
    }
    return response.content;
  }

  async completeWithTools(
    messages: readonly LlmChatMessage[],
    tools: readonly LlmToolDefinition[],
    executeTool: LlmToolExecutor,
    maxOutputTokens?: number,
  ): Promise<string> {
    if (tools.length === 0) return this.complete(messages, maxOutputTokens);
    let conversation: LlmCompletionMessage[] = [...messages];
    const loopDeadline: number | undefined = this.options.maxToolLoopDurationMs === undefined
      ? undefined
      : Date.now() + Math.max(1, Math.floor(this.options.maxToolLoopDurationMs));
    const maxToolRounds: number | undefined = this.options.maxToolRounds
      ?? (loopDeadline === undefined ? 4 : undefined);
    const maxToolCallsTotal: number | undefined = this.options.maxToolCallsTotal === undefined
      ? loopDeadline === undefined ? 16 : undefined
      : Math.max(
        1,
        Math.min(MAX_LLM_TOOL_CALLS, Math.floor(this.options.maxToolCallsTotal)),
      );
    let completedToolCalls: number = 0;
    for (let round: number = 0; ; round += 1) {
      if (loopDeadline !== undefined && Date.now() >= loopDeadline) {
        return this.degradeAfterToolLimit(conversation, maxOutputTokens, '');
      }
      const response: LlmCompletionResponse = await this.request(conversation, tools, maxOutputTokens);
      if (response.toolCalls.length === 0) return response.content;
      if (loopDeadline !== undefined && Date.now() >= loopDeadline) {
        return this.degradeAfterToolLimit(conversation, maxOutputTokens, '');
      }
      if (maxToolCallsTotal !== undefined
        && completedToolCalls + response.toolCalls.length > maxToolCallsTotal) {
        return this.degradeAfterToolLimit(conversation, maxOutputTokens, response.content);
      }
      if (maxToolRounds !== undefined && round === maxToolRounds) {
        return this.degradeAfterToolLimit(conversation, maxOutputTokens, response.content);
      }

      conversation.push({
        role: 'assistant',
        content: response.content,
        tool_calls: response.toolCalls,
        ...(response.reasoningContent ? { reasoning_content: response.reasoningContent } : {}),
        ...(response.responsesOutput ? { responsesOutput: response.responsesOutput } : {}),
      });
      completedToolCalls += response.toolCalls.length;
      for (const toolCall of response.toolCalls) {
        let toolContent: string;
        try {
          toolContent = await executeTool(toolCall);
        } catch {
          toolContent = JSON.stringify({ error: 'Tool execution failed' });
        }
        conversation.push({ role: 'tool', content: toolContent, tool_call_id: toolCall.id });
      }
    }
    return this.degradeAfterToolLimit(conversation, maxOutputTokens, '');
  }

  private async degradeAfterToolLimit(
    conversation: readonly LlmCompletionMessage[],
    maxOutputTokens: number | undefined,
    lastContent: string,
  ): Promise<string> {
    if (lastContent.trim()) return lastContent;
    const finalMessages: LlmCompletionMessage[] = [
      ...conversation,
      {
        role: 'user',
        content: '工具循环已触发资源或时间安全保护。请基于已检索到的证据直接回答；证据不足时明确说明"无法从当前记录确定"。',
      },
    ];
    try {
      const response: LlmCompletionResponse = await this.request(finalMessages, [], maxOutputTokens);
      return response.content.trim() ? response.content : PARTIAL_EVIDENCE_NOTICE;
    } catch (error: unknown) {
      if (error instanceof LlmProviderError && error.code === 'LLM_PROVIDER_OUTPUT_TRUNCATED') {
        throw error;
      }
      // Tool exhaustion is a bounded degradation path. If the provider also
      // refuses the final no-tool request, keep the job answerable and make
      // the loss of completeness explicit instead of surfacing another 502.
      return PARTIAL_EVIDENCE_NOTICE;
    }
  }

  private async request(
    messages: readonly LlmCompletionMessage[],
    tools: readonly LlmToolDefinition[] = [],
    maxOutputTokens: number = this.options.maxOutputTokens,
  ): Promise<LlmCompletionResponse> {
    const keepWaiting: boolean = this.options.waitForProviderResponse === true;
    const maxAttempts: number = keepWaiting
      ? 1 + Math.max(0, Math.floor(this.options.maxRetries ?? DEFAULT_WAIT_MAX_RETRIES))
      : 3;
    const delayMs: number = Math.max(0, Math.floor(this.options.retryDelayMs ?? 1000));
    let tokenBudget: number = Math.min(maxOutputTokens, this.options.maxOutputTokens);
    for (let attempt: number = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const response: LlmCompletionResponse = await this.requestOnce(messages, tools, tokenBudget);
        if (response.finishReason === 'length') {
          throw new LlmProviderError(
            'LLM provider stopped because the output or context token limit was reached',
            undefined,
            'LLM_PROVIDER_OUTPUT_TRUNCATED',
          );
        }
        if (response.content !== '' || response.toolCalls.length > 0) return response;
        if (attempt === maxAttempts) {
          throw new LlmProviderError('LLM provider returned an empty chat message');
        }
      } catch (error: unknown) {
        if (!keepWaiting || !canRetryWithoutHttpError(error) || attempt === maxAttempts) throw error;
      }
      await retryDelay(delayMs);
      // Reasoning models can spend the whole budget on reasoning_content and
      // then return empty content with no tool calls; give them more room.
      tokenBudget = Math.min(this.options.maxOutputTokens, Math.ceil(tokenBudget * 2));
    }
    throw new LlmProviderError('LLM provider returned an empty chat message');
  }

  private async requestOnce(
    messages: readonly LlmCompletionMessage[],
    tools: readonly LlmToolDefinition[],
    maxOutputTokens: number,
  ): Promise<LlmCompletionResponse> {
    if (messages.length === 0) throw new LlmProviderError('chat messages must not be empty');
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.options.apiKey) {
      if (this.protocol === 'anthropic-messages') {
        headers['x-api-key'] = this.options.apiKey;
        headers['anthropic-version'] = '2023-06-01';
      } else {
        headers.authorization = `Bearer ${this.options.apiKey}`;
      }
    }

    // Configuration profiles may carry the optional OpenCode decoration even
    // when the selected provider is native DeepSeek/OpenAI. Strip only that
    // decoration before sending; preserve the rest of the model identifier.
    const model: string = normalizeOpenCodeGoModel(this.options.model);
    const requestBody: Record<string, unknown> = this.protocol === 'responses'
      ? {
        model,
        input: responsesInput(messages, this.options.provider === 'deepseek'),
        max_output_tokens: maxOutputTokens,
        ...(this.options.effort ? { reasoning: { effort: this.options.effort } } : {}),
        ...(tools.length > 0 ? { tools: responsesToolDefinitions(tools) } : {}),
      }
      : this.protocol === 'anthropic-messages'
        ? (() => {
          const converted = anthropicMessages(messages);
          return {
            model,
            ...(converted.system ? { system: converted.system } : {}),
            messages: converted.messages,
            max_tokens: maxOutputTokens,
            temperature: 0.2,
            ...(tools.length > 0 ? { tools: anthropicToolDefinitions(tools) } : {}),
          };
        })()
        : {
          model,
          messages,
          temperature: 0.2,
          max_tokens: maxOutputTokens,
          ...(tools.length > 0 ? { tools, tool_choice: 'auto' } : {}),
        };

    let response: Response;
    let text: string;
    try {
      ({ response, responseText: text } = await boundedFetch(
        this.endpoint,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(requestBody),
        },
        {
          timeoutMs: this.options.waitForProviderResponse === true
            ? this.options.requestTimeoutMs ?? GENEROUS_REQUEST_TIMEOUT_MS
            : this.options.requestTimeoutMs ?? DEFAULT_LLM_REQUEST_TIMEOUT_MS,
          maxResponseBytes: this.options.maxResponseBytes ?? DEFAULT_LLM_MAX_RESPONSE_BYTES,
          // In open-ended mode an HTTP error status is already a terminal
          // provider decision; do not wait forever for a verbose error body.
          shouldReadBody: this.options.waitForProviderResponse === true
            ? (providerResponse: Response): boolean => providerResponse.ok
            : undefined,
          fetch: this.fetchFn,
        },
      ));
    } catch (error: unknown) {
      const operation: string = this.protocol === 'responses'
        ? 'Responses completion'
        : this.protocol === 'anthropic-messages'
          ? 'Anthropic message completion'
          : 'chat completion';
      throw boundedFetchFailure(error, operation);
    }

    if (!response.ok) {
      const detail: string = providerErrorDetail(text);
      throw new LlmProviderError(
        `LLM provider returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
        response.status,
      );
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new LlmProviderError('LLM provider returned invalid JSON');
    }
    if (this.protocol === 'responses') return parseResponsesResponse(body);
    if (this.protocol === 'anthropic-messages') return parseAnthropicResponse(body);
    if (!isRecord(body) || !Array.isArray(body.choices) || body.choices.length === 0) {
      throw new LlmProviderError('LLM provider returned no chat choices');
    }
    const firstChoice: unknown = body.choices[0];
    const message: unknown = isRecord(firstChoice) ? firstChoice.message : undefined;
    if (!isRecord(message)) {
      throw new LlmProviderError('LLM provider returned no chat message');
    }
    const content: string = typeof message.content === 'string' ? message.content.trim() : '';
    const reasoningContent: string | undefined = typeof message.reasoning_content === 'string'
      && message.reasoning_content.trim()
      ? message.reasoning_content
      : undefined;
    const finishReason: string | undefined = isRecord(firstChoice)
      && typeof firstChoice.finish_reason === 'string'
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
}
