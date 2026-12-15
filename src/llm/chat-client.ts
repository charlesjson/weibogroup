import {
  DEFAULT_LLM_MAX_RESPONSE_BYTES,
  DEFAULT_LLM_REQUEST_TIMEOUT_MS,
  type LlmProviderId,
  type ReasoningEffort,
  type ReasoningWireMode,
} from './config.js';
import { boundedFetch, BoundedFetchError } from '../http/bounded-fetch.js';
import { isRecord } from '../utils/helpers.js';
import { LlmProviderError, LlmToolAbortError } from './chat-errors.js';
import {
  createLlmSseParser,
  createLlmTransport,
  modelsEndpoint,
  protocolHeaders,
  type LlmSseParser,
  type LlmTransport,
} from './chat-transport.js';
import type { LlmTransportProtocol } from './protocol.js';
import type {
  LlmChatMessage,
  LlmCompletionHooks,
  LlmCompletionMessage,
  LlmCompletionResponse,
  LlmDetailedCompletion,
  LlmStreamDelta,
  LlmStreamDeltaCallback,
  LlmToolDefinition,
  LlmToolExecutor,
} from './chat-types.js';

export type {
  LlmChatMessage,
  LlmCompletionHooks,
  LlmCompletionMessage,
  LlmCompletionResponse,
  LlmDetailedCompletion,
  LlmMessageRole,
  LlmStreamDelta,
  LlmStreamDeltaCallback,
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
  /** Provider slug selected by the persisted provider profile. */
  provider?: LlmProviderId;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Reasoning effort applied according to protocol + reasoningWireMode. */
  effort?: ReasoningEffort;
  reasoningWireMode?: ReasoningWireMode;
  temperature?: number;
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
  /** Request SSE streaming from the provider when supported. */
  stream?: boolean;
  fetch?: typeof fetch;
}

export interface ListLlmModelsOptions {
  protocol: LlmTransportProtocol;
  baseUrl: string;
  apiKey?: string;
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

function normalizeCompletionHooks(
  hooksOrCallback?: LlmCompletionHooks | LlmStreamDeltaCallback,
): LlmCompletionHooks | undefined {
  if (!hooksOrCallback) return undefined;
  return typeof hooksOrCallback === 'function' ? { onDelta: hooksOrCallback } : hooksOrCallback;
}

interface ReasoningStepSection {
  label?: string;
  text: string;
}

function renderReasoningSteps(
  completed: readonly ReasoningStepSection[],
  current?: ReasoningStepSection,
): string {
  const sections: ReasoningStepSection[] = [...completed];
  if (current && current.text.trim()) {
    sections.push({ label: current.label, text: current.text.trim() });
  }
  if (sections.length === 0) return '';
  return sections
    .map((section: ReasoningStepSection): string =>
      section.label ? `### ${section.label}\n\n${section.text}` : section.text,
    )
    .join('\n\n');
}

function parseContentLengthHeader(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const parsed: number = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function stripResponsesSummary(body: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!isRecord(body.reasoning) || !('summary' in body.reasoning)) return undefined;
  const nextReasoning: Record<string, unknown> = { ...body.reasoning };
  delete nextReasoning.summary;
  return { ...body, reasoning: nextReasoning };
}

async function readBoundedTextBody(
  response: Response,
  maxBytes: number,
  timeoutPromise?: Promise<never>,
): Promise<string> {
  const declared: number | undefined = parseContentLengthHeader(response.headers.get('content-length'));
  if (declared !== undefined && declared > maxBytes) {
    void response.body?.cancel().catch(() => undefined);
    throw new BoundedFetchError(
      'response_too_large',
      `response exceeded ${maxBytes} bytes`,
      response.status,
      maxBytes,
    );
  }
  if (!response.body) return '';
  const reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total: number = 0;
  try {
    while (true) {
      const readResult: ReadableStreamReadResult<Uint8Array<ArrayBuffer>> = timeoutPromise
        ? await Promise.race([reader.read(), timeoutPromise])
        : await reader.read();
      if (readResult.done) break;
      total += readResult.value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new BoundedFetchError(
          'response_too_large',
          `response exceeded ${maxBytes} bytes`,
          response.status,
          maxBytes,
        );
      }
      chunks.push(readResult.value);
    }
    return Buffer.concat(
      chunks.map((chunk) => Buffer.from(chunk)),
      total,
    ).toString('utf8');
  } catch (error: unknown) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function readSseStream(
  response: Response,
  parser: LlmSseParser,
  maxBytes: number,
  timeoutPromise?: Promise<never>,
): Promise<LlmCompletionResponse> {
  if (!response.body) return parser.finalize();
  const reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> = response.body.getReader();
  const decoder: TextDecoder = new TextDecoder('utf-8');
  let totalBytes: number = 0;
  let lineBuffer: string = '';
  let currentEvent: string = '';
  let dataLines: string[] = [];

  const dispatchEvent = (): void => {
    if (dataLines.length === 0) {
      currentEvent = '';
      return;
    }
    const payload: string = dataLines.join('\n');
    const eventName: string = currentEvent;
    currentEvent = '';
    dataLines = [];
    parser.pushEvent(eventName, payload);
  };

  const processLine = (rawLine: string): void => {
    const line: string = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      dispatchEvent();
      return;
    }
    if (line.startsWith(':')) return;
    const colon: number = line.indexOf(':');
    const field: string = colon === -1 ? line : line.slice(0, colon);
    let value: string = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') {
      currentEvent = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  };

  try {
    while (true) {
      const readResult: ReadableStreamReadResult<Uint8Array<ArrayBuffer>> = timeoutPromise
        ? await Promise.race([reader.read(), timeoutPromise])
        : await reader.read();
      if (readResult.done) break;
      totalBytes += readResult.value.byteLength;
      if (totalBytes > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new BoundedFetchError(
          'response_too_large',
          `response exceeded ${maxBytes} bytes`,
          response.status,
          maxBytes,
        );
      }
      lineBuffer += decoder.decode(readResult.value, { stream: true });
      let newlineIndex: number = lineBuffer.indexOf('\n');
      while (newlineIndex !== -1) {
        processLine(lineBuffer.slice(0, newlineIndex));
        lineBuffer = lineBuffer.slice(newlineIndex + 1);
        newlineIndex = lineBuffer.indexOf('\n');
      }
    }
    const trailing: string = decoder.decode();
    if (trailing) lineBuffer += trailing;
    if (lineBuffer.length > 0) processLine(lineBuffer);
    dispatchEvent();
    return parser.finalize();
  } catch (error: unknown) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export class OpenAiChatClient {
  private readonly transport: LlmTransport;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: OpenAiChatClientOptions) {
    this.transport = createLlmTransport(options);
    this.fetchFn = options.fetch ?? globalThis.fetch;
  }

  async completeDetailed(
    messages: readonly LlmChatMessage[],
    maxOutputTokens?: number,
    hooksOrOnDelta?: LlmCompletionHooks | LlmStreamDeltaCallback,
  ): Promise<LlmDetailedCompletion> {
    const hooks: LlmCompletionHooks | undefined = normalizeCompletionHooks(hooksOrOnDelta);
    let streamedReasoning: string = '';
    let thinkingStartMs: number | null = null;
    const onDelta: LlmStreamDeltaCallback | undefined = hooks
      ? (delta: LlmStreamDelta): void => {
          if (delta.reasoningDelta) {
            if (thinkingStartMs === null) thinkingStartMs = Date.now();
            streamedReasoning += delta.reasoningDelta;
            hooks.onReasoningSnapshot?.(streamedReasoning.trim(), Date.now() - thinkingStartMs);
          }
          hooks.onDelta?.(delta);
        }
      : undefined;
    const response: LlmCompletionResponse = await this.request(messages, [], maxOutputTokens, onDelta);
    if (response.toolCalls.length > 0) {
      throw new LlmProviderError('LLM provider requested tools but tool calling was not enabled');
    }
    if (response.reasoningContent) {
      hooks?.onReasoningSnapshot?.(response.reasoningContent, response.thinkingDurationMs);
    }
    return {
      content: response.content,
      ...(response.reasoningContent ? { reasoningContent: response.reasoningContent } : {}),
      ...(response.thinkingDurationMs !== undefined
        ? { thinkingDurationMs: response.thinkingDurationMs }
        : {}),
    };
  }

  async complete(messages: readonly LlmChatMessage[], maxOutputTokens?: number): Promise<string> {
    return (await this.completeDetailed(messages, maxOutputTokens)).content;
  }

  async completeWithToolsDetailed(
    messages: readonly LlmChatMessage[],
    tools: readonly LlmToolDefinition[],
    executeTool: LlmToolExecutor,
    maxOutputTokens?: number,
    hooksOrOnDelta?: LlmCompletionHooks | LlmStreamDeltaCallback,
  ): Promise<LlmDetailedCompletion> {
    if (tools.length === 0) return this.completeDetailed(messages, maxOutputTokens, hooksOrOnDelta);
    const hooks: LlmCompletionHooks | undefined = normalizeCompletionHooks(hooksOrOnDelta);
    let conversation: LlmCompletionMessage[] = [...messages];
    const completedSections: ReasoningStepSection[] = [];
    let usedTools: boolean = false;
    let totalThinkingDurationMs: number = 0;
    let hasThinkingDuration: boolean = false;

    const buildResult = (content: string): LlmDetailedCompletion => {
      const rendered: string = renderReasoningSteps(completedSections);
      return {
        content,
        ...(rendered ? { reasoningContent: rendered } : {}),
        ...(hasThinkingDuration ? { thinkingDurationMs: totalThinkingDurationMs } : {}),
      };
    };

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
        return this.degradeAfterToolLimit(
          conversation,
          maxOutputTokens,
          '',
          completedSections,
          usedTools,
          totalThinkingDurationMs,
          hasThinkingDuration,
          hooks,
        );
      }
      let turnReasoning: string = '';
      let turnThinkingStartMs: number | null = null;
      const tentativeLabel: string | undefined = usedTools ? '综合推理' : undefined;
      const turnOnDelta: LlmStreamDeltaCallback | undefined = hooks
        ? (delta: LlmStreamDelta): void => {
            if (delta.reasoningDelta) {
              if (turnThinkingStartMs === null) turnThinkingStartMs = Date.now();
              turnReasoning += delta.reasoningDelta;
              const liveDuration: number = totalThinkingDurationMs + (Date.now() - turnThinkingStartMs);
              hooks.onReasoningSnapshot?.(
                renderReasoningSteps(completedSections, { label: tentativeLabel, text: turnReasoning }),
                liveDuration,
              );
            }
            hooks.onDelta?.(delta);
          }
        : undefined;

      const response: LlmCompletionResponse = await this.request(
        conversation,
        tools,
        maxOutputTokens,
        turnOnDelta,
      );
      if (response.thinkingDurationMs !== undefined) {
        totalThinkingDurationMs += response.thinkingDurationMs;
        hasThinkingDuration = true;
      }

      if (response.toolCalls.length === 0) {
        if (response.reasoningContent?.trim()) {
          completedSections.push({
            label: usedTools ? '综合推理' : undefined,
            text: response.reasoningContent.trim(),
          });
        }
        const rendered: string = renderReasoningSteps(completedSections);
        if (rendered) {
          hooks?.onReasoningSnapshot?.(
            rendered,
            hasThinkingDuration ? totalThinkingDurationMs : undefined,
          );
        }
        return buildResult(response.content);
      }

      const toolNames: string[] = [
        ...new Set(response.toolCalls.map((call) => call.function.name).filter(Boolean)),
      ];
      const stepLabel: string = toolNames.length > 0 ? `检索核验 · ${toolNames.join(' / ')}` : '检索核验';
      if (response.reasoningContent?.trim()) {
        completedSections.push({ label: stepLabel, text: response.reasoningContent.trim() });
      }
      usedTools = true;
      const snapshotAfterToolTurn: string = renderReasoningSteps(completedSections);
      if (snapshotAfterToolTurn) {
        hooks?.onReasoningSnapshot?.(
          snapshotAfterToolTurn,
          hasThinkingDuration ? totalThinkingDurationMs : undefined,
        );
      }

      if (loopDeadline !== undefined && Date.now() >= loopDeadline) {
        return this.degradeAfterToolLimit(
          conversation,
          maxOutputTokens,
          '',
          completedSections,
          usedTools,
          totalThinkingDurationMs,
          hasThinkingDuration,
          hooks,
        );
      }
      if (
        maxToolCallsTotal !== undefined &&
        completedToolCalls + response.toolCalls.length > maxToolCallsTotal
      ) {
        return this.degradeAfterToolLimit(
          conversation,
          maxOutputTokens,
          response.content,
          completedSections,
          usedTools,
          totalThinkingDurationMs,
          hasThinkingDuration,
          hooks,
        );
      }
      if (maxToolRounds !== undefined && round === maxToolRounds) {
        return this.degradeAfterToolLimit(
          conversation,
          maxOutputTokens,
          response.content,
          completedSections,
          usedTools,
          totalThinkingDurationMs,
          hasThinkingDuration,
          hooks,
        );
      }

      hooks?.onToolCalls?.(toolNames);

      conversation.push({
        role: 'assistant',
        content: response.content,
        tool_calls: response.toolCalls,
        ...(response.reasoningContent ? { reasoning_content: response.reasoningContent } : {}),
        ...(response.responsesOutput ? { responsesOutput: response.responsesOutput } : {}),
        ...(response.anthropicThinkingBlocks
          ? { anthropicThinkingBlocks: response.anthropicThinkingBlocks }
          : {}),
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
    return this.degradeAfterToolLimit(
      conversation,
      maxOutputTokens,
      '',
      completedSections,
      usedTools,
      totalThinkingDurationMs,
      hasThinkingDuration,
      hooks,
    );
  }

  async completeWithTools(
    messages: readonly LlmChatMessage[],
    tools: readonly LlmToolDefinition[],
    executeTool: LlmToolExecutor,
    maxOutputTokens?: number,
  ): Promise<string> {
    return (await this.completeWithToolsDetailed(messages, tools, executeTool, maxOutputTokens)).content;
  }

  private async degradeAfterToolLimit(
    conversation: readonly LlmCompletionMessage[],
    maxOutputTokens: number | undefined,
    lastContent: string,
    completedSections: ReasoningStepSection[],
    usedTools: boolean,
    initialThinkingDurationMs: number,
    initialHasThinkingDuration: boolean,
    hooks?: LlmCompletionHooks,
  ): Promise<LlmDetailedCompletion> {
    let totalThinkingDurationMs: number = initialThinkingDurationMs;
    let hasThinkingDuration: boolean = initialHasThinkingDuration;
    const buildResult = (content: string): LlmDetailedCompletion => {
      const rendered: string = renderReasoningSteps(completedSections);
      return {
        content,
        ...(rendered ? { reasoningContent: rendered } : {}),
        ...(hasThinkingDuration ? { thinkingDurationMs: totalThinkingDurationMs } : {}),
      };
    };
    if (lastContent.trim()) return buildResult(lastContent);
    const finalMessages: LlmCompletionMessage[] = [
      ...conversation,
      {
        role: 'user',
        content:
          '工具循环已触发资源或时间安全保护。请基于已检索到的证据直接回答；证据不足时明确说明"无法从当前记录确定"。',
      },
    ];
    try {
      let turnReasoning: string = '';
      let turnThinkingStartMs: number | null = null;
      const turnOnDelta: LlmStreamDeltaCallback | undefined = hooks
        ? (delta: LlmStreamDelta): void => {
            if (delta.reasoningDelta) {
              if (turnThinkingStartMs === null) turnThinkingStartMs = Date.now();
              turnReasoning += delta.reasoningDelta;
              const liveDuration: number = totalThinkingDurationMs + (Date.now() - turnThinkingStartMs);
              hooks.onReasoningSnapshot?.(
                renderReasoningSteps(completedSections, {
                  label: usedTools ? '综合推理' : undefined,
                  text: turnReasoning,
                }),
                liveDuration,
              );
            }
            hooks.onDelta?.(delta);
          }
        : undefined;
      const response: LlmCompletionResponse = await this.request(
        finalMessages,
        [],
        maxOutputTokens,
        turnOnDelta,
      );
      if (response.thinkingDurationMs !== undefined) {
        totalThinkingDurationMs += response.thinkingDurationMs;
        hasThinkingDuration = true;
      }
      if (response.reasoningContent?.trim()) {
        completedSections.push({
          label: usedTools ? '综合推理' : undefined,
          text: response.reasoningContent.trim(),
        });
      }
      return buildResult(response.content.trim() ? response.content : PARTIAL_EVIDENCE_NOTICE);
    } catch (error: unknown) {
      if (error instanceof LlmProviderError && error.code === 'LLM_PROVIDER_OUTPUT_TRUNCATED') {
        throw error;
      }
      // Tool exhaustion is a bounded degradation path. If the provider also
      // refuses the final no-tool request, keep the job answerable and make
      // the loss of completeness explicit instead of surfacing another 502.
      return buildResult(PARTIAL_EVIDENCE_NOTICE);
    }
  }

  private async request(
    messages: readonly LlmCompletionMessage[],
    tools: readonly LlmToolDefinition[] = [],
    maxOutputTokens: number = this.options.maxOutputTokens,
    onDelta?: LlmStreamDeltaCallback,
  ): Promise<LlmCompletionResponse> {
    const keepWaiting: boolean = this.options.waitForProviderResponse === true;
    const maxAttempts: number = keepWaiting
      ? 1 + Math.max(0, Math.floor(this.options.maxRetries ?? DEFAULT_WAIT_MAX_RETRIES))
      : 3;
    const delayMs: number = Math.max(0, Math.floor(this.options.retryDelayMs ?? 1000));
    let tokenBudget: number = Math.min(maxOutputTokens, this.options.maxOutputTokens);
    for (let attempt: number = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const response: LlmCompletionResponse = await this.requestOnce(
          messages,
          tools,
          tokenBudget,
          onDelta,
        );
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
    onDelta?: LlmStreamDeltaCallback,
  ): Promise<LlmCompletionResponse> {
    if (messages.length === 0) throw new LlmProviderError('chat messages must not be empty');
    const headers: Record<string, string> = this.transport.headers(this.options.apiKey);
    const baseBody: Record<string, unknown> = this.transport.requestBody(messages, tools, maxOutputTokens);
    const wantStream: boolean = Boolean(onDelta || this.options.stream);

    let currentBody: Record<string, unknown> = wantStream ? { ...baseBody, stream: true } : baseBody;
    let useStream: boolean = wantStream;
    let retriedWithoutSummary: boolean = false;
    let retriedWithoutStream: boolean = false;

    while (true) {
      try {
        return await this.executeHttpRequest(headers, currentBody, useStream, onDelta);
      } catch (error: unknown) {
        if (!(error instanceof LlmProviderError) || error.statusCode !== 400) throw error;
        const msgLower: string = error.message.toLowerCase();
        const canDropSummary: boolean =
          this.transport.protocol === 'responses' &&
          !retriedWithoutSummary &&
          isRecord(currentBody.reasoning) &&
          'summary' in currentBody.reasoning;
        const canDropStream: boolean = useStream && !retriedWithoutStream;

        if (canDropStream && (!canDropSummary || msgLower.includes('stream'))) {
          retriedWithoutStream = true;
          useStream = false;
          const nextBody: Record<string, unknown> = { ...currentBody };
          delete nextBody.stream;
          currentBody = nextBody;
          continue;
        }
        if (canDropSummary) {
          retriedWithoutSummary = true;
          const stripped: Record<string, unknown> | undefined = stripResponsesSummary(currentBody);
          if (stripped) {
            currentBody = stripped;
            continue;
          }
        }
        if (canDropStream) {
          retriedWithoutStream = true;
          useStream = false;
          const nextBody: Record<string, unknown> = { ...currentBody };
          delete nextBody.stream;
          currentBody = nextBody;
          continue;
        }
        throw error;
      }
    }
  }

  private async executeHttpRequest(
    headers: Record<string, string>,
    requestBody: Record<string, unknown>,
    useStream: boolean,
    onDelta?: LlmStreamDeltaCallback,
  ): Promise<LlmCompletionResponse> {
    const timeoutMs: number | undefined =
      this.options.waitForProviderResponse === true
        ? (this.options.requestTimeoutMs ?? GENEROUS_REQUEST_TIMEOUT_MS)
        : (this.options.requestTimeoutMs ?? DEFAULT_LLM_REQUEST_TIMEOUT_MS);
    const maxResponseBytes: number = this.options.maxResponseBytes ?? DEFAULT_LLM_MAX_RESPONSE_BYTES;

    if (!useStream) {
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
            timeoutMs,
            maxResponseBytes,
            // In open-ended mode an HTTP error status is already a terminal
            // provider decision; still read 400 so summary/stream fallback works.
            shouldReadBody:
              this.options.waitForProviderResponse === true
                ? (providerResponse: Response): boolean =>
                    providerResponse.ok || providerResponse.status === 400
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
      const parsed: LlmCompletionResponse = this.transport.parseResponse(body);
      if (onDelta) {
        if (parsed.reasoningContent) onDelta({ reasoningDelta: parsed.reasoningContent });
        if (parsed.content) onDelta({ contentDelta: parsed.content });
      }
      return parsed;
    }

    // Streaming fetch respecting timeoutMs and maxResponseBytes.
    const hasTimeout: boolean =
      timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0;
    const controller: AbortController | undefined = hasTimeout ? new AbortController() : undefined;
    let timedOut: boolean = false;
    let rejectTimeout: ((reason?: unknown) => void) | undefined;
    const timeoutPromise: Promise<never> | undefined = hasTimeout
      ? new Promise<never>((_resolve, reject) => {
          rejectTimeout = reject;
        })
      : undefined;
    const timer: ReturnType<typeof setTimeout> | undefined = hasTimeout
      ? setTimeout(() => {
          timedOut = true;
          controller?.abort();
          rejectTimeout?.(new Error('bounded stream fetch timed out'));
        }, timeoutMs as number)
      : undefined;

    let response: Response;
    try {
      const fetchInit: RequestInit = {
        method: 'POST',
        headers,
        body: JSON.stringify(requestBody),
        ...(controller ? { signal: controller.signal } : {}),
      };
      const responsePromise: Promise<Response> = Promise.resolve().then(() =>
        this.fetchFn(this.transport.endpoint, fetchInit),
      );
      response = timeoutPromise ? await Promise.race([responsePromise, timeoutPromise]) : await responsePromise;
    } catch {
      if (timer !== undefined) clearTimeout(timer);
      if (timedOut) {
        throw boundedFetchFailure(
          new BoundedFetchError('timeout', `request timed out after ${timeoutMs} ms`),
          this.transport.operation,
        );
      }
      throw boundedFetchFailure(
        new BoundedFetchError('request_failed', 'request failed before a response was received'),
        this.transport.operation,
      );
    }

    if (!response.ok) {
      let errorText: string = '';
      try {
        if (this.options.waitForProviderResponse !== true || response.status === 400) {
          errorText = await readBoundedTextBody(response, Math.min(maxResponseBytes, 64 * 1024), timeoutPromise);
        } else {
          void response.body?.cancel().catch(() => undefined);
        }
      } catch {
        // Ignore error body read failures when status is already non-OK.
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      const detail: string = providerErrorDetail(errorText);
      throw new LlmProviderError(
        `LLM provider returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
        response.status,
      );
    }

    const contentType: string = (response.headers.get('content-type') ?? '').toLowerCase();
    try {
      if (contentType.includes('text/event-stream')) {
        const parser: LlmSseParser = createLlmSseParser(this.transport.protocol, onDelta);
        const result: LlmCompletionResponse = await readSseStream(
          response,
          parser,
          maxResponseBytes,
          timeoutPromise,
        );
        if (timer !== undefined) clearTimeout(timer);
        return result;
      }

      const text: string = await readBoundedTextBody(response, maxResponseBytes, timeoutPromise);
      if (timer !== undefined) clearTimeout(timer);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new LlmProviderError('LLM provider returned invalid JSON');
      }
      const parsed: LlmCompletionResponse = this.transport.parseResponse(body);
      if (onDelta) {
        if (parsed.reasoningContent) onDelta({ reasoningDelta: parsed.reasoningContent });
        if (parsed.content) onDelta({ contentDelta: parsed.content });
      }
      return parsed;
    } catch (error: unknown) {
      if (timer !== undefined) clearTimeout(timer);
      if (timedOut) {
        throw boundedFetchFailure(
          new BoundedFetchError('timeout', `response body timed out after ${timeoutMs} ms`, response.status),
          this.transport.operation,
        );
      }
      if (error instanceof LlmProviderError) throw error;
      if (error instanceof BoundedFetchError) {
        throw boundedFetchFailure(error, this.transport.operation);
      }
      throw boundedFetchFailure(
        new BoundedFetchError('response_read_failed', 'response body could not be read', response.status),
        this.transport.operation,
      );
    }
  }
}
