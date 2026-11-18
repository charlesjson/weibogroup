import {
  DEFAULT_LLM_MAX_RESPONSE_BYTES,
  DEFAULT_LLM_REQUEST_TIMEOUT_MS,
  type LlmReasoningEffort,
  type LlmProvider,
} from './config.js';
import { boundedFetch, BoundedFetchError } from '../http/bounded-fetch.js';
import { isRecord } from '../utils/helpers.js';
import { LlmProviderError, LlmToolAbortError } from './chat-errors.js';
import { createLlmTransport, modelsEndpoint, protocolHeaders, type LlmTransport } from './chat-transport.js';
import type { LlmTransportProtocol } from './protocol.js';
import type {
  LlmChatMessage,
  LlmCompletionMessage,
  LlmCompletionResponse,
  LlmToolDefinition,
  LlmToolExecutor,
} from './chat-types.js';

export type {
  LlmChatMessage,
  LlmCompletionMessage,
  LlmCompletionResponse,
  LlmMessageRole,
  LlmToolCall,
  LlmToolDefinition,
  LlmToolExecutor,
  LlmToolResultMessage,
} from './chat-types.js';
export { LlmProviderError, LlmToolAbortError, llmTransportErrorCode } from './chat-errors.js';
export type { LlmProviderErrorCode, LlmTransportErrorCode } from './chat-errors.js';
export type { LlmTransportProtocol } from './protocol.js';

export const MAX_LLM_TOOL_CALLS: number = 64;
const PARTIAL_EVIDENCE_NOTICE: string =
  '工具调用已达到安全保护上限，以下回答仅基于已获取的部分证据；证据不足时请明确说明。';
const GENEROUS_REQUEST_TIMEOUT_MS: number = 300_000;
const DEFAULT_WAIT_MAX_RETRIES: number = 10;

export interface OpenAiChatClientOptions {
  /** Explicit wire protocol selected by the persisted provider profile. */
  provider?: LlmProvider;
  protocol: LlmTransportProtocol;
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
  protocol: LlmTransportProtocol;
  baseUrl: string;
  apiKey: string;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  fetch?: typeof fetch;
}

function providerErrorDetail(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}

function boundedFetchFailure(error: unknown, operation: string): LlmProviderError {
  if (error instanceof BoundedFetchError) {
    if (error.kind === 'timeout') {
      return new LlmProviderError(`LLM ${operation} timed out`, error.status, 'LLM_PROVIDER_TIMEOUT');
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
  return error instanceof LlmProviderError && typeof error.statusCode === 'number' && error.statusCode >= 400;
}

function canRetryWithoutHttpError(error: unknown): boolean {
  if (hasExplicitHttpError(error)) return false;
  if (!(error instanceof LlmProviderError)) return true;
  return (
    error.code === 'LLM_PROVIDER_TIMEOUT' ||
    error.code === 'LLM_PROVIDER_REQUEST_FAILED' ||
    error.code === 'LLM_PROVIDER_RESPONSE_READ_FAILED'
  );
}

function retryDelay(delayMs: number): Promise<void> {
  if (delayMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}

export async function listOpenAiCompatibleModels(options: ListLlmModelsOptions): Promise<string[]> {
  let response: Response;
  let text: string;
  try {
    ({ response, responseText: text } = await boundedFetch(
      modelsEndpoint(options.baseUrl),
      {
        method: 'GET',
        headers: protocolHeaders(options.protocol, options.apiKey),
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
  private readonly transport: LlmTransport;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: OpenAiChatClientOptions) {
    this.transport = createLlmTransport(options);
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
    const loopDeadline: number | undefined =
      this.options.maxToolLoopDurationMs === undefined
        ? undefined
        : Date.now() + Math.max(1, Math.floor(this.options.maxToolLoopDurationMs));
    const maxToolRounds: number | undefined =
      this.options.maxToolRounds ?? (loopDeadline === undefined ? 4 : undefined);
    const maxToolCallsTotal: number | undefined =
      this.options.maxToolCallsTotal === undefined
        ? loopDeadline === undefined
          ? 16
          : undefined
        : Math.max(1, Math.min(MAX_LLM_TOOL_CALLS, Math.floor(this.options.maxToolCallsTotal)));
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
      if (
        maxToolCallsTotal !== undefined &&
        completedToolCalls + response.toolCalls.length > maxToolCallsTotal
      ) {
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
        } catch (error: unknown) {
          if (error instanceof LlmToolAbortError) throw error;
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
        content:
          '工具循环已触发资源或时间安全保护。请基于已检索到的证据直接回答；证据不足时明确说明"无法从当前记录确定"。',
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
    const headers: Record<string, string> = this.transport.headers(this.options.apiKey);
    const requestBody: Record<string, unknown> = this.transport.requestBody(messages, tools, maxOutputTokens);

    let response: Response;
    let text: string;
    try {
      ({ response, responseText: text } = await boundedFetch(
        this.transport.endpoint,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(requestBody),
        },
        {
          timeoutMs:
            this.options.waitForProviderResponse === true
              ? (this.options.requestTimeoutMs ?? GENEROUS_REQUEST_TIMEOUT_MS)
              : (this.options.requestTimeoutMs ?? DEFAULT_LLM_REQUEST_TIMEOUT_MS),
          maxResponseBytes: this.options.maxResponseBytes ?? DEFAULT_LLM_MAX_RESPONSE_BYTES,
          // In open-ended mode an HTTP error status is already a terminal
          // provider decision; do not wait forever for a verbose error body.
          shouldReadBody:
            this.options.waitForProviderResponse === true
              ? (providerResponse: Response): boolean => providerResponse.ok
              : undefined,
          fetch: this.fetchFn,
        },
      ));
    } catch (error: unknown) {
      throw boundedFetchFailure(error, this.transport.operation);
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
    return this.transport.parseResponse(body);
  }
}
