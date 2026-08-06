import {
  DEFAULT_LLM_MAX_RESPONSE_BYTES,
  DEFAULT_LLM_REQUEST_TIMEOUT_MS,
} from '../config.js';
import { boundedFetch, BoundedFetchError } from '../http/bounded-fetch.js';
import { isRecord } from '../utils/helpers.js';

export type LlmMessageRole = 'system' | 'user' | 'assistant';

export interface LlmChatMessage {
  role: LlmMessageRole;
  content: string;
  tool_calls?: readonly LlmToolCall[];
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
}

export const MAX_LLM_TOOL_CALLS: number = 64;
const PARTIAL_EVIDENCE_NOTICE: string = '工具调用已达到安全保护上限，以下回答仅基于已获取的部分证据；证据不足时请明确说明。';
const GENEROUS_REQUEST_TIMEOUT_MS: number = 300_000;
const DEFAULT_WAIT_MAX_RETRIES: number = 10;

export interface OpenAiChatClientOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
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
  | 'LLM_PROVIDER_RESPONSE_READ_FAILED';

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
  | 'LLM_PROVIDER_RESPONSE_READ_FAILED';

export function llmTransportErrorCode(error: unknown): LlmTransportErrorCode | undefined {
  if (!(error instanceof LlmProviderError)) return undefined;
  return error.code === 'LLM_PROVIDER_TIMEOUT'
    || error.code === 'LLM_PROVIDER_RESPONSE_TOO_LARGE'
    || error.code === 'LLM_PROVIDER_REQUEST_FAILED'
    || error.code === 'LLM_PROVIDER_RESPONSE_READ_FAILED'
    ? error.code
    : undefined;
}

function chatCompletionsEndpoint(baseUrl: string): URL {
  const url: URL = new URL(baseUrl);
  const normalizedPath: string = url.pathname.replace(/\/+$/, '');
  url.pathname = normalizedPath.endsWith('/chat/completions')
    ? normalizedPath
    : `${normalizedPath}/chat/completions`.replace(/^\/+/, '/');
  return url;
}

function modelsEndpoint(baseUrl: string): URL {
  const url: URL = new URL(baseUrl);
  const normalizedPath: string = url.pathname.replace(/\/+$/, '');
  const servicePath: string = normalizedPath.endsWith('/chat/completions')
    ? normalizedPath.slice(0, -'/chat/completions'.length)
    : normalizedPath;
  url.pathname = `${servicePath}/models`.replace(/^\/+/, '/');
  return url;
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
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: OpenAiChatClientOptions) {
    this.endpoint = chatCompletionsEndpoint(options.baseUrl);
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
    } catch {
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
    let tokenBudget: number = maxOutputTokens;
    for (let attempt: number = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const response: LlmCompletionResponse = await this.requestOnce(messages, tools, tokenBudget);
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
      tokenBudget = Math.min(32_768, Math.ceil(tokenBudget * 2));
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
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;

    const requestBody: Record<string, unknown> = {
      model: this.options.model,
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
      throw boundedFetchFailure(error, 'chat completion');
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
    if (!isRecord(body) || !Array.isArray(body.choices) || body.choices.length === 0) {
      throw new LlmProviderError('LLM provider returned no chat choices');
    }
    const firstChoice: unknown = body.choices[0];
    const message: unknown = isRecord(firstChoice) ? firstChoice.message : undefined;
    if (!isRecord(message)) {
      throw new LlmProviderError('LLM provider returned no chat message');
    }
    const content: string = typeof message.content === 'string' ? message.content.trim() : '';
    const rawToolCalls: unknown = message.tool_calls;
    const toolCalls: LlmToolCall[] = Array.isArray(rawToolCalls)
      ? rawToolCalls.map((toolCall: unknown, index: number): LlmToolCall => parseToolCall(toolCall, index))
      : [];
    if (!content && toolCalls.length === 0) {
      return { content: '', toolCalls };
    }
    return { content, toolCalls };
  }
}
