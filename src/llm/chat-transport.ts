import type { LlmProviderId, ReasoningEffort, ReasoningWireMode } from './config.js';
import { isRecord } from '../utils/helpers.js';
import { LlmProviderError } from './chat-errors.js';
import { parseLlmTransportProtocol, type LlmTransportProtocol } from './protocol.js';
import type {
  LlmCompletionMessage,
  LlmCompletionResponse,
  LlmStreamDeltaCallback,
  LlmToolCall,
  LlmToolDefinition,
} from './chat-types.js';

export interface LlmTransportOptions {
  /** Provider slug used for DeepSeek Responses tool-turn compatibility and wire hints. */
  provider?: LlmProviderId;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  model: string;
  effort?: ReasoningEffort;
  reasoningWireMode?: ReasoningWireMode;
  temperature?: number;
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
  const trimmedKey: string = apiKey?.trim() ?? '';
  if (validatedProtocol === 'anthropic-messages') {
    if (trimmedKey) {
      headers['x-api-key'] = trimmedKey;
      headers['anthropic-version'] = '2023-06-01';
    } else {
      headers['anthropic-version'] = '2023-06-01';
    }
  } else if (trimmedKey) {
    headers.authorization = `Bearer ${trimmedKey}`;
  }
  return headers;
}

const THINKING_BUDGET_BY_EFFORT: Readonly<Record<Exclude<ReasoningEffort, 'off'>, number>> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  max: 32768,
};

export function thinkingBudgetForEffort(effort: Exclude<ReasoningEffort, 'off'>): number {
  return THINKING_BUDGET_BY_EFFORT[effort];
}

const REASONING_TAG_NAMES: readonly string[] = ['think', 'thought', 'thinking', 'reasoning'];
const OPENING_REASONING_TAGS: readonly { name: string; tag: string }[] = REASONING_TAG_NAMES.map(
  (name: string): { name: string; tag: string } => ({ name, tag: `<${name}>` }),
);

/**
 * Stateful splitter for inline reasoning tags (`<think>`, `<thought>`,
 * `<thinking>`, `<reasoning>`, case-insensitive). Separates tag contents into
 * reasoning deltas even when opening or closing tags are split across SSE chunks.
 */
export class InlineReasoningTagSplitter {
  private activeTag: string | null = null;
  private pending: string = '';
  private seenContent: boolean = false;
  private hadReasoning: boolean = false;
  private needsReasoningSeparator: boolean = false;
  private justClosedTag: boolean = false;

  push(chunk: string): { reasoningDelta: string; contentDelta: string } {
    if (!chunk) return { reasoningDelta: '', contentDelta: '' };
    this.pending += chunk;
    let reasoningOut: string = '';
    let contentOut: string = '';

    const appendReasoning = (text: string): void => {
      if (!text) return;
      if (this.needsReasoningSeparator) {
        reasoningOut += '\n\n';
        this.needsReasoningSeparator = false;
      }
      reasoningOut += text;
      this.hadReasoning = true;
    };

    const appendContent = (text: string): void => {
      if (!text) return;
      let slice: string = text;
      if (this.justClosedTag && !this.seenContent) {
        slice = slice.replace(/^\s+/u, '');
        if (!slice) return;
        this.justClosedTag = false;
      } else {
        this.justClosedTag = false;
      }
      contentOut += slice;
      this.seenContent = true;
    };

    while (this.pending.length > 0) {
      if (this.activeTag === null) {
        const ltIndex: number = this.pending.indexOf('<');
        if (ltIndex === -1) {
          appendContent(this.pending);
          this.pending = '';
          break;
        }
        if (ltIndex > 0) {
          appendContent(this.pending.slice(0, ltIndex));
          this.pending = this.pending.slice(ltIndex);
        }
        const lower: string = this.pending.toLowerCase();
        const exactMatch = OPENING_REASONING_TAGS.find((entry) => lower.startsWith(entry.tag));
        if (exactMatch) {
          this.activeTag = exactMatch.name;
          if (this.hadReasoning) this.needsReasoningSeparator = true;
          this.pending = this.pending.slice(exactMatch.tag.length);
          continue;
        }
        const isPrefix: boolean = OPENING_REASONING_TAGS.some((entry) => entry.tag.startsWith(lower));
        if (isPrefix) break;
        appendContent('<');
        this.pending = this.pending.slice(1);
      } else {
        const closeTag: string = `</${this.activeTag}>`;
        const ltIndex: number = this.pending.indexOf('<');
        if (ltIndex === -1) {
          appendReasoning(this.pending);
          this.pending = '';
          break;
        }
        if (ltIndex > 0) {
          appendReasoning(this.pending.slice(0, ltIndex));
          this.pending = this.pending.slice(ltIndex);
        }
        const lower: string = this.pending.toLowerCase();
        if (lower.startsWith(closeTag)) {
          this.activeTag = null;
          this.justClosedTag = true;
          this.pending = this.pending.slice(closeTag.length);
          continue;
        }
        if (closeTag.startsWith(lower)) break;
        appendReasoning('<');
        this.pending = this.pending.slice(1);
      }
    }

    return { reasoningDelta: reasoningOut, contentDelta: contentOut };
  }

  flush(): { reasoningDelta: string; contentDelta: string } {
    if (!this.pending) return { reasoningDelta: '', contentDelta: '' };
    const rest: string = this.pending;
    this.pending = '';
    if (this.activeTag !== null) {
      const prefix: string = this.needsReasoningSeparator ? '\n\n' : '';
      this.needsReasoningSeparator = false;
      this.hadReasoning = true;
      return { reasoningDelta: `${prefix}${rest}`, contentDelta: '' };
    }
    const content: string =
      this.justClosedTag && !this.seenContent ? rest.replace(/^\s+/u, '') : rest;
    this.justClosedTag = false;
    if (content) this.seenContent = true;
    return { reasoningDelta: '', contentDelta: content };
  }
}

export function extractThinkTagReasoning(content: string): { content: string; reasoningContent?: string } {
  if (!content.includes('<')) return { content };
  const splitter: InlineReasoningTagSplitter = new InlineReasoningTagSplitter();
  const first = splitter.push(content);
  const rest = splitter.flush();
  const reasoning: string = `${first.reasoningDelta}${rest.reasoningDelta}`.trim();
  const stripped: string = `${first.contentDelta}${rest.contentDelta}`;
  if (!reasoning && stripped === content) return { content };
  return {
    content: stripped.trim(),
    ...(reasoning ? { reasoningContent: reasoning } : {}),
  };
}

function mergeReasoning(existing: string | undefined, extra: string | undefined): string | undefined {
  const a: string = existing?.trim() ?? '';
  const b: string = extra?.trim() ?? '';
  if (!a && !b) return undefined;
  if (!a) return b;
  if (!b) return a;
  if (a === b || a.includes(b)) return a;
  return `${a}\n\n${b}`;
}

function isReasoningContentPart(part: Record<string, unknown>): boolean {
  if (part.thought === true) return true;
  const type: string = typeof part.type === 'string' ? part.type.toLowerCase() : '';
  return (
    type === 'thinking' ||
    type === 'thought' ||
    type === 'reasoning' ||
    type === 'reasoning_text' ||
    type === 'summary_text'
  );
}

function extractReasoningObjectText(value: unknown, streaming: boolean): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const text: string = extractReasoningObjectText(item, streaming);
      if (streaming ? text.length > 0 : text.trim().length > 0) {
        parts.push(streaming ? text : text.trim());
      }
    }
    return parts.join(streaming ? '' : '\n\n');
  }
  if (!isRecord(value)) return '';
  if (typeof value.type === 'string' && value.type.toLowerCase().startsWith('reasoning.encrypted')) {
    return '';
  }
  for (const field of ['text', 'summary', 'thinking', 'reasoning', 'thought', 'content'] as const) {
    const candidate: unknown = value[field];
    if (candidate === undefined || candidate === null) continue;
    const text: string = extractReasoningObjectText(candidate, streaming);
    if (streaming ? text.length > 0 : text.trim().length > 0) return text;
  }
  return '';
}

function extractChatReasoningField(obj: Record<string, unknown>, streaming: boolean): string {
  const nonEmpty = (val: string): boolean => (streaming ? val.length > 0 : val.trim().length > 0);
  if (typeof obj.reasoning_content === 'string' && nonEmpty(obj.reasoning_content)) {
    return obj.reasoning_content;
  }
  if (obj.reasoning !== undefined && obj.reasoning !== null) {
    const text: string = extractReasoningObjectText(obj.reasoning, streaming);
    if (nonEmpty(text)) return text;
  }
  if (Array.isArray(obj.reasoning_details)) {
    const text: string = extractReasoningObjectText(obj.reasoning_details, streaming);
    if (nonEmpty(text)) return text;
  }
  if (typeof obj.thought === 'string' && nonEmpty(obj.thought)) {
    return obj.thought;
  }
  if (typeof obj.thinking === 'string' && nonEmpty(obj.thinking)) {
    return obj.thinking;
  }
  return '';
}

function extractContentPartText(part: Record<string, unknown>): string {
  for (const field of ['text', 'thinking', 'thought', 'reasoning', 'summary', 'content'] as const) {
    const val: unknown = part[field];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return '';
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
    if (message.role === 'assistant' && message.anthropicThinkingBlocks?.length) {
      blocks.push(...message.anthropicThinkingBlocks);
    }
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

function responseReasoningBlocks(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) {
    return value.flatMap((block: unknown): string[] => responseReasoningBlocks(block));
  }
  if (!isRecord(value)) return [];
  if (typeof value.type === 'string' && value.type.toLowerCase().startsWith('reasoning.encrypted')) {
    return [];
  }
  for (const field of ['text', 'summary', 'reasoning', 'thinking', 'content'] as const) {
    if (value[field] === undefined || value[field] === null) continue;
    const nested: string[] = responseReasoningBlocks(value[field]);
    if (nested.length > 0) return nested;
  }
  return [];
}

function parseResponsesResponse(body: unknown): LlmCompletionResponse {
  if (!isRecord(body) || !Array.isArray(body.output)) {
    throw new LlmProviderError('LLM provider returned no Responses output');
  }
  const outputItems: Array<Record<string, unknown>> = body.output.filter(isRecord);
  const contentParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: LlmToolCall[] = [];
  for (const item of outputItems) {
    if (item.type === 'message') {
      if (typeof item.content === 'string') {
        if (item.content) contentParts.push(item.content);
      } else if (Array.isArray(item.content)) {
        for (const block of item.content) {
          if (typeof block === 'string') {
            if (block) contentParts.push(block);
          } else if (isRecord(block)) {
            if (isReasoningContentPart(block)) {
              const rText: string = extractContentPartText(block).trim();
              if (rText) reasoningParts.push(rText);
            } else if (typeof block.text === 'string') {
              contentParts.push(block.text);
            }
          }
        }
      }
    }
    if (item.type === 'reasoning') {
      const summaryParts: string[] = responseReasoningBlocks(item.summary);
      if (summaryParts.length > 0) {
        reasoningParts.push(...summaryParts);
      } else {
        const contentReasoning: string[] = responseReasoningBlocks(item.content);
        if (contentReasoning.length > 0) {
          reasoningParts.push(...contentReasoning);
        } else if (typeof item.text === 'string' && item.text.trim()) {
          reasoningParts.push(item.text.trim());
        }
      }
    }
    if (item.type === 'function_call') toolCalls.push(parseResponsesToolCall(item, toolCalls.length));
  }
  if (reasoningParts.length === 0 && body.reasoning !== undefined && body.reasoning !== null) {
    reasoningParts.push(...responseReasoningBlocks(body.reasoning));
  }
  const fallbackText: string = typeof body.output_text === 'string' ? body.output_text : '';
  const incompleteReason: unknown = isRecord(body.incomplete_details)
    ? body.incomplete_details.reason
    : undefined;
  const finishReason: string | undefined =
    body.status === 'incomplete' && incompleteReason === 'max_output_tokens' ? 'length' : undefined;
  let content: string = (contentParts.join('') || fallbackText).trim();
  let reasoningContent: string | undefined =
    reasoningParts.length > 0 ? reasoningParts.map((part) => part.trim()).filter(Boolean).join('\n\n') : undefined;
  if (content) {
    const extracted: { content: string; reasoningContent?: string } = extractThinkTagReasoning(content);
    content = extracted.content;
    reasoningContent = mergeReasoning(reasoningContent, extracted.reasoningContent);
  }
  return {
    content,
    toolCalls,
    responsesOutput: outputItems,
    ...(finishReason ? { finishReason } : {}),
    ...(reasoningContent ? { reasoningContent } : {}),
  };
}

function parseAnthropicResponse(body: unknown): LlmCompletionResponse {
  if (!isRecord(body) || !Array.isArray(body.content)) {
    throw new LlmProviderError('LLM provider returned no Anthropic message content');
  }
  const contentParts: string[] = [];
  const reasoningParts: string[] = [];
  const thinkingBlocks: Array<Record<string, unknown>> = [];
  const toolCalls: LlmToolCall[] = [];
  for (const item of body.content) {
    if (!isRecord(item)) continue;
    if (item.type === 'thinking') {
      thinkingBlocks.push(item);
      const trace: string =
        typeof item.thinking === 'string' && item.thinking.trim()
          ? item.thinking.trim()
          : typeof item.text === 'string' && item.text.trim()
            ? item.text.trim()
            : '';
      if (trace) reasoningParts.push(trace);
    } else if (item.type === 'redacted_thinking') {
      thinkingBlocks.push(item);
    }
    if (item.type === 'text' && typeof item.text === 'string') contentParts.push(item.text);
    if (item.type === 'tool_use') toolCalls.push(parseAnthropicToolCall(item, toolCalls.length));
  }
  const finishReason: string | undefined = body.stop_reason === 'max_tokens' ? 'length' : undefined;
  let content: string = contentParts.join('').trim();
  let reasoningContent: string | undefined =
    reasoningParts.length > 0 ? reasoningParts.join('\n\n') : undefined;
  if (content) {
    const extracted: { content: string; reasoningContent?: string } = extractThinkTagReasoning(content);
    content = extracted.content;
    reasoningContent = mergeReasoning(reasoningContent, extracted.reasoningContent);
  }
  return {
    content,
    toolCalls,
    ...(finishReason ? { finishReason } : {}),
    ...(reasoningContent ? { reasoningContent } : {}),
    ...(thinkingBlocks.length > 0 ? { anthropicThinkingBlocks: thinkingBlocks } : {}),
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
  const contentParts: string[] = [];
  const arrayReasoningParts: string[] = [];
  if (typeof message.content === 'string') {
    contentParts.push(message.content);
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (typeof part === 'string') {
        contentParts.push(part);
      } else if (isRecord(part)) {
        if (isReasoningContentPart(part)) {
          const rText: string = extractContentPartText(part).trim();
          if (rText) arrayReasoningParts.push(rText);
        } else if (part.type === 'text' || part.type === 'output_text' || typeof part.text === 'string') {
          if (typeof part.text === 'string') contentParts.push(part.text);
        }
      }
    }
  }
  let content: string = contentParts.join('').trim();
  const fieldReasoning: string = extractChatReasoningField(message, false);
  let reasoningContent: string | undefined = mergeReasoning(
    fieldReasoning || undefined,
    arrayReasoningParts.length > 0 ? arrayReasoningParts.join('\n\n') : undefined,
  );
  if (content) {
    const extracted: { content: string; reasoningContent?: string } = extractThinkTagReasoning(content);
    content = extracted.content;
    reasoningContent = mergeReasoning(reasoningContent, extracted.reasoningContent);
  }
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

export interface LlmSseParser {
  pushEvent(eventName: string, data: string): void;
  finalize(): LlmCompletionResponse;
}

export function createLlmSseParser(
  protocol: LlmTransportProtocol,
  onDelta?: LlmStreamDeltaCallback,
): LlmSseParser {
  const splitter: InlineReasoningTagSplitter = new InlineReasoningTagSplitter();
  const reasoningChunks: string[] = [];
  const contentChunks: string[] = [];
  let thinkingStartMs: number | null = null;
  let thinkingEndMs: number | null = null;
  let finishReason: string | undefined;

  const emitReasoning = (text: string): void => {
    if (!text) return;
    if (thinkingStartMs === null) thinkingStartMs = Date.now();
    reasoningChunks.push(text);
    onDelta?.({ reasoningDelta: text });
  };

  const emitContent = (text: string): void => {
    if (!text) return;
    if (thinkingStartMs !== null && thinkingEndMs === null) thinkingEndMs = Date.now();
    contentChunks.push(text);
    onDelta?.({ contentDelta: text });
  };

  const emitSplitContent = (text: string): void => {
    if (!text) return;
    const split = splitter.push(text);
    if (split.reasoningDelta) emitReasoning(split.reasoningDelta);
    if (split.contentDelta) emitContent(split.contentDelta);
  };

  const markToolActivity = (): void => {
    if (thinkingStartMs !== null && thinkingEndMs === null) thinkingEndMs = Date.now();
  };

  const flushSplitter = (): void => {
    const rest = splitter.flush();
    if (rest.reasoningDelta) emitReasoning(rest.reasoningDelta);
    if (rest.contentDelta) emitContent(rest.contentDelta);
  };

  const thinkingDurationMs = (): number | undefined =>
    thinkingStartMs !== null ? Math.max(0, (thinkingEndMs ?? Date.now()) - thinkingStartMs) : undefined;

  if (protocol === 'chat-completions') {
    const toolSlots = new Map<number, { id: string; name: string; arguments: string }>();
    return {
      pushEvent(_eventName: string, data: string): void {
        const trimmed: string = data.trim();
        if (!trimmed || trimmed === '[DONE]') return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (!isRecord(parsed) || !Array.isArray(parsed.choices) || parsed.choices.length === 0) return;
        const choice: unknown = parsed.choices[0];
        if (!isRecord(choice)) return;
        if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
          finishReason = choice.finish_reason;
        }
        const delta: unknown = isRecord(choice.delta)
          ? choice.delta
          : isRecord(choice.message)
            ? choice.message
            : undefined;
        if (!isRecord(delta)) return;
        const reasoningText: string = extractChatReasoningField(delta, true);
        if (reasoningText) emitReasoning(reasoningText);
        if (typeof delta.content === 'string') {
          emitSplitContent(delta.content);
        } else if (Array.isArray(delta.content)) {
          for (const part of delta.content) {
            if (typeof part === 'string') {
              emitSplitContent(part);
            } else if (isRecord(part)) {
              if (isReasoningContentPart(part)) {
                emitReasoning(extractContentPartText(part));
              } else if (
                part.type === 'text' ||
                part.type === 'output_text' ||
                typeof part.text === 'string'
              ) {
                if (typeof part.text === 'string') emitSplitContent(part.text);
              }
            }
          }
        }
        if (Array.isArray(delta.tool_calls)) {
          markToolActivity();
          for (const rawTool of delta.tool_calls) {
            if (!isRecord(rawTool)) continue;
            const idx: number =
              typeof rawTool.index === 'number' && Number.isInteger(rawTool.index) && rawTool.index >= 0
                ? rawTool.index
                : toolSlots.size;
            const slot = toolSlots.get(idx) ?? { id: '', name: '', arguments: '' };
            toolSlots.set(idx, slot);
            if (typeof rawTool.id === 'string' && rawTool.id) slot.id = rawTool.id;
            if (isRecord(rawTool.function)) {
              if (typeof rawTool.function.name === 'string' && rawTool.function.name) {
                slot.name += rawTool.function.name;
              }
              if (typeof rawTool.function.arguments === 'string') {
                slot.arguments += rawTool.function.arguments;
              }
            }
          }
        }
      },
      finalize(): LlmCompletionResponse {
        flushSplitter();
        const sortedEntries = [...toolSlots.entries()].sort(([a], [b]) => a - b);
        const toolCalls: LlmToolCall[] = [];
        for (const [, slot] of sortedEntries) {
          const name: string = slot.name.trim();
          if (!name) continue;
          toolCalls.push({
            id: slot.id.trim() || `tool_call_${toolCalls.length + 1}`,
            type: 'function',
            function: { name, arguments: slot.arguments || '{}' },
          });
        }
        const content: string = contentChunks.join('').trim();
        const reasoningContent: string | undefined = reasoningChunks.join('').trim() || undefined;
        const duration: number | undefined = thinkingDurationMs();
        return {
          content,
          toolCalls,
          ...(finishReason ? { finishReason } : {}),
          ...(reasoningContent ? { reasoningContent } : {}),
          ...(duration !== undefined ? { thinkingDurationMs: duration } : {}),
        };
      },
    };
  }

  if (protocol === 'responses') {
    const outputItems = new Map<number, Record<string, unknown>>();
    const toolSlots = new Map<number, { id: string; itemId: string; name: string; arguments: string }>();
    let completedResponse: Record<string, unknown> | undefined;
    let streamedSummaryReasoning: boolean = false;

    const findToolSlot = (
      outputIndex: unknown,
      itemId: unknown,
    ): { id: string; itemId: string; name: string; arguments: string } | undefined => {
      if (typeof outputIndex === 'number' && toolSlots.has(outputIndex)) {
        return toolSlots.get(outputIndex);
      }
      if (typeof itemId === 'string' && itemId) {
        for (const slot of toolSlots.values()) {
          if (slot.itemId === itemId || slot.id === itemId) return slot;
        }
      }
      return undefined;
    };

    return {
      pushEvent(eventName: string, data: string): void {
        const trimmed: string = data.trim();
        if (!trimmed || trimmed === '[DONE]') return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (!isRecord(parsed)) return;
        const evType: string = (typeof parsed.type === 'string' ? parsed.type : '') || eventName;
        if (evType === 'response.reasoning_summary_text.delta') {
          if (typeof parsed.delta === 'string' && parsed.delta) {
            streamedSummaryReasoning = true;
            emitReasoning(parsed.delta);
          }
          return;
        }
        if (evType === 'response.reasoning_text.delta') {
          if (!streamedSummaryReasoning && typeof parsed.delta === 'string' && parsed.delta) {
            emitReasoning(parsed.delta);
          }
          return;
        }
        if (evType === 'response.output_text.delta') {
          if (typeof parsed.delta === 'string' && parsed.delta) {
            emitSplitContent(parsed.delta);
          }
          return;
        }
        if (evType === 'response.output_item.added' && isRecord(parsed.item)) {
          const idx: number =
            typeof parsed.output_index === 'number' ? parsed.output_index : outputItems.size;
          outputItems.set(idx, parsed.item);
          if (parsed.item.type === 'function_call') {
            markToolActivity();
            const callId: unknown = parsed.item.call_id ?? parsed.item.id;
            toolSlots.set(idx, {
              id: typeof callId === 'string' ? callId : '',
              itemId: typeof parsed.item.id === 'string' ? parsed.item.id : '',
              name: typeof parsed.item.name === 'string' ? parsed.item.name : '',
              arguments: typeof parsed.item.arguments === 'string' ? parsed.item.arguments : '',
            });
          }
          return;
        }
        if (evType === 'response.function_call_arguments.delta') {
          markToolActivity();
          const slot = findToolSlot(parsed.output_index, parsed.item_id);
          if (slot && typeof parsed.delta === 'string') {
            slot.arguments += parsed.delta;
          }
          return;
        }
        if (evType === 'response.function_call_arguments.done') {
          const slot = findToolSlot(parsed.output_index, parsed.item_id);
          if (slot && typeof parsed.arguments === 'string') {
            slot.arguments = parsed.arguments;
          }
          return;
        }
        if (evType === 'response.output_item.done' && isRecord(parsed.item)) {
          const idx: number =
            typeof parsed.output_index === 'number' ? parsed.output_index : outputItems.size;
          outputItems.set(idx, parsed.item);
          if (parsed.item.type === 'function_call') {
            markToolActivity();
            const callId: unknown = parsed.item.call_id ?? parsed.item.id;
            toolSlots.set(idx, {
              id: typeof callId === 'string' ? callId : '',
              itemId: typeof parsed.item.id === 'string' ? parsed.item.id : '',
              name: typeof parsed.item.name === 'string' ? parsed.item.name : '',
              arguments: parseStructuredToolArguments(parsed.item.arguments),
            });
          }
          return;
        }
        if (evType === 'response.completed' || evType === 'response.incomplete' || evType === 'response.done') {
          completedResponse = isRecord(parsed.response) ? parsed.response : parsed;
        }
      },
      finalize(): LlmCompletionResponse {
        flushSplitter();
        let responsesOutput: Array<Record<string, unknown>> = [...outputItems.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, item]) => item);
        let toolCalls: LlmToolCall[] = [];
        for (const [, slot] of [...toolSlots.entries()].sort(([a], [b]) => a - b)) {
          const name: string = slot.name.trim();
          if (!name) continue;
          toolCalls.push({
            id: slot.id.trim() || `tool_call_${toolCalls.length + 1}`,
            type: 'function',
            function: { name, arguments: slot.arguments || '{}' },
          });
        }
        if (completedResponse && Array.isArray(completedResponse.output)) {
          const parsedCompleted: LlmCompletionResponse = parseResponsesResponse(completedResponse);
          if (parsedCompleted.responsesOutput && parsedCompleted.responsesOutput.length > 0) {
            responsesOutput = [...parsedCompleted.responsesOutput];
          }
          if (parsedCompleted.finishReason) finishReason = parsedCompleted.finishReason;
          if (parsedCompleted.toolCalls.length > 0) toolCalls = parsedCompleted.toolCalls;
          if (reasoningChunks.join('').trim() === '' && parsedCompleted.reasoningContent) {
            emitReasoning(parsedCompleted.reasoningContent);
          }
          if (contentChunks.join('').trim() === '' && parsedCompleted.content) {
            emitContent(parsedCompleted.content);
          }
        }
        const content: string = contentChunks.join('').trim();
        const reasoningContent: string | undefined = reasoningChunks.join('').trim() || undefined;
        const duration: number | undefined = thinkingDurationMs();
        return {
          content,
          toolCalls,
          ...(responsesOutput.length > 0 ? { responsesOutput } : {}),
          ...(finishReason ? { finishReason } : {}),
          ...(reasoningContent ? { reasoningContent } : {}),
          ...(duration !== undefined ? { thinkingDurationMs: duration } : {}),
        };
      },
    };
  }

  // anthropic-messages
  const blocks = new Map<
    number,
    {
      type: string;
      thinking: string;
      signature: string;
      text: string;
      id: string;
      name: string;
      inputJson: string;
      raw: Record<string, unknown>;
    }
  >();
  return {
    pushEvent(eventName: string, data: string): void {
      const trimmed: string = data.trim();
      if (!trimmed || trimmed === '[DONE]') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      const evType: string = (typeof parsed.type === 'string' ? parsed.type : '') || eventName;
      if (evType === 'content_block_start' && isRecord(parsed.content_block)) {
        const idx: number = typeof parsed.index === 'number' ? parsed.index : blocks.size;
        const cb: Record<string, unknown> = parsed.content_block;
        const type: string = typeof cb.type === 'string' ? cb.type : '';
        const initialThinking: string =
          typeof cb.thinking === 'string'
            ? cb.thinking
            : type === 'thinking' && typeof cb.text === 'string'
              ? cb.text
              : '';
        const initialText: string = type === 'text' && typeof cb.text === 'string' ? cb.text : '';
        const initialInput: string =
          type === 'tool_use' && isRecord(cb.input) && Object.keys(cb.input).length > 0
            ? JSON.stringify(cb.input)
            : '';
        blocks.set(idx, {
          type,
          thinking: initialThinking,
          signature: typeof cb.signature === 'string' ? cb.signature : '',
          text: initialText,
          id: typeof cb.id === 'string' ? cb.id : '',
          name: typeof cb.name === 'string' ? cb.name : '',
          inputJson: initialInput,
          raw: { ...cb },
        });
        if (type === 'thinking' && initialThinking) emitReasoning(initialThinking);
        if (type === 'text' && initialText) emitSplitContent(initialText);
        if (type === 'tool_use') markToolActivity();
        return;
      }
      if (evType === 'content_block_delta' && isRecord(parsed.delta)) {
        const idx: number = typeof parsed.index === 'number' ? parsed.index : 0;
        const slot = blocks.get(idx);
        const delta: Record<string, unknown> = parsed.delta;
        if (delta.type === 'thinking_delta') {
          const t: string =
            typeof delta.thinking === 'string'
              ? delta.thinking
              : typeof delta.text === 'string'
                ? delta.text
                : '';
          if (t) {
            if (slot) slot.thinking += t;
            emitReasoning(t);
          }
        } else if (delta.type === 'signature_delta') {
          if (slot && typeof delta.signature === 'string') slot.signature += delta.signature;
        } else if (delta.type === 'text_delta') {
          if (typeof delta.text === 'string' && delta.text) {
            if (slot) slot.text += delta.text;
            emitSplitContent(delta.text);
          }
        } else if (delta.type === 'input_json_delta') {
          markToolActivity();
          if (slot && typeof delta.partial_json === 'string') {
            slot.inputJson += delta.partial_json;
          }
        }
        return;
      }
      if (evType === 'message_delta' && isRecord(parsed.delta)) {
        if (parsed.delta.stop_reason === 'max_tokens') finishReason = 'length';
      }
    },
    finalize(): LlmCompletionResponse {
      flushSplitter();
      const thinkingBlocks: Array<Record<string, unknown>> = [];
      const toolCalls: LlmToolCall[] = [];
      for (const [, slot] of [...blocks.entries()].sort(([a], [b]) => a - b)) {
        if (slot.type === 'thinking') {
          thinkingBlocks.push({
            type: 'thinking',
            thinking: slot.thinking,
            ...(slot.signature ? { signature: slot.signature } : {}),
          });
        } else if (slot.type === 'redacted_thinking') {
          thinkingBlocks.push(slot.raw);
        } else if (slot.type === 'tool_use') {
          const name: string = slot.name.trim();
          if (!name) continue;
          toolCalls.push({
            id: slot.id.trim() || `tool_call_${toolCalls.length + 1}`,
            type: 'function',
            function: { name, arguments: slot.inputJson.trim() || '{}' },
          });
        }
      }
      const content: string = contentChunks.join('').trim();
      const reasoningContent: string | undefined = reasoningChunks.join('').trim() || undefined;
      const duration: number | undefined = thinkingDurationMs();
      return {
        content,
        toolCalls,
        ...(finishReason ? { finishReason } : {}),
        ...(reasoningContent ? { reasoningContent } : {}),
        ...(thinkingBlocks.length > 0 ? { anthropicThinkingBlocks: thinkingBlocks } : {}),
        ...(duration !== undefined ? { thinkingDurationMs: duration } : {}),
      };
    },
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
      const effort: ReasoningEffort | undefined = options.effort;
      const wireMode: ReasoningWireMode | undefined = options.reasoningWireMode;
      const explicitTemperature: number | undefined =
        typeof options.temperature === 'number' && Number.isFinite(options.temperature)
          ? options.temperature
          : undefined;
      if (protocol === 'responses') {
        const hasReasoning: boolean = Boolean(effort && effort !== 'off' && wireMode !== 'none');
        const reasoningPayload: Record<string, unknown> | undefined = hasReasoning
          ? {
              effort,
              ...(options.provider !== 'deepseek' ? { summary: 'auto' } : {}),
            }
          : undefined;
        return {
          model,
          input: responsesInput(messages, options.provider === 'deepseek'),
          max_output_tokens: maxOutputTokens,
          ...(reasoningPayload ? { reasoning: reasoningPayload } : {}),
          ...(!hasReasoning && explicitTemperature !== undefined ? { temperature: explicitTemperature } : {}),
          ...(tools.length > 0 ? { tools: responsesToolDefinitions(tools) } : {}),
        };
      }
      if (protocol === 'anthropic-messages') {
        const converted: ReturnType<typeof anthropicMessages> = anthropicMessages(messages);
        const activeThinking: boolean =
          Boolean(effort && effort !== 'off') &&
          (wireMode === 'anthropic_thinking' || wireMode === undefined);
        if (activeThinking) {
          const budgetTokens: number = thinkingBudgetForEffort(effort as Exclude<ReasoningEffort, 'off'>);
          const effectiveMaxTokens: number =
            maxOutputTokens <= budgetTokens ? budgetTokens + Math.max(1024, maxOutputTokens) : maxOutputTokens;
          return {
            model,
            ...(converted.system ? { system: converted.system } : {}),
            messages: converted.messages,
            max_tokens: effectiveMaxTokens,
            thinking: { type: 'enabled', budget_tokens: budgetTokens },
            ...(tools.length > 0 ? { tools: anthropicToolDefinitions(tools) } : {}),
          };
        }
        return {
          model,
          ...(converted.system ? { system: converted.system } : {}),
          messages: converted.messages,
          max_tokens: maxOutputTokens,
          temperature: explicitTemperature ?? 0.2,
          ...(tools.length > 0 ? { tools: anthropicToolDefinitions(tools) } : {}),
        };
      }
      const chatBody: Record<string, unknown> = {
        model,
        messages,
        max_tokens: maxOutputTokens,
        ...(tools.length > 0 ? { tools, tool_choice: 'auto' } : {}),
      };
      let temperatureLocked: boolean = false;
      if (effort && wireMode && wireMode !== 'none') {
        if (wireMode === 'openai_effort' || wireMode === 'gemini_thinking') {
          if (effort !== 'off') {
            chatBody.reasoning_effort = effort;
          }
        } else if (wireMode === 'deepseek_thinking') {
          if (effort === 'off') {
            chatBody.thinking = { type: 'disabled' };
          } else {
            chatBody.thinking = { type: 'enabled' };
            temperatureLocked = true;
          }
        } else if (wireMode === 'qwen_thinking') {
          if (effort === 'off') {
            chatBody.enable_thinking = false;
          } else {
            chatBody.enable_thinking = true;
            chatBody.thinking_budget = thinkingBudgetForEffort(effort);
          }
        } else if (wireMode === 'zhipu_thinking') {
          chatBody.thinking = { type: effort === 'off' ? 'disabled' : 'enabled' };
        } else if (wireMode === 'ark_thinking') {
          if (effort === 'off') {
            chatBody.thinking = { type: 'disabled' };
          } else {
            chatBody.thinking = { type: 'enabled' };
            if (effort === 'minimal' || effort === 'low' || effort === 'medium' || effort === 'high') {
              chatBody.reasoning_effort = effort;
            }
          }
        }
      }
      if (!temperatureLocked) {
        chatBody.temperature = explicitTemperature ?? 0.2;
      }
      return chatBody;
    },
    parseResponse(body: unknown): LlmCompletionResponse {
      if (protocol === 'responses') return parseResponsesResponse(body);
      if (protocol === 'anthropic-messages') return parseAnthropicResponse(body);
      return parseChatResponse(body);
    },
  };
}
