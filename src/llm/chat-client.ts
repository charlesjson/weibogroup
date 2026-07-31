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

export interface OpenAiChatClientOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  maxOutputTokens: number;
  /** Guardrail for model-directed tool loops; defaults to four for generic callers. */
  maxToolRounds?: number;
  /** Guardrail across all rounds, including calls returned together in one provider response. */
  maxToolCallsTotal?: number;
  fetch?: typeof fetch;
}

export interface ListLlmModelsOptions {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
}

export class LlmProviderError extends Error {
  constructor(message: string, readonly statusCode?: number) {
    super(message);
    this.name = 'LlmProviderError';
  }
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
  try {
    response = await (options.fetch ?? globalThis.fetch)(modelsEndpoint(options.baseUrl), {
      method: 'GET',
      headers: { authorization: `Bearer ${options.apiKey}` },
    });
  } catch (error: unknown) {
    const message: string = error instanceof Error ? error.message : String(error);
    throw new LlmProviderError(`LLM model listing failed: ${message}`);
  }
  const text: string = await response.text();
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
    const maxToolRounds: number = this.options.maxToolRounds ?? 4;
    const maxToolCallsTotal: number = Math.max(
      1,
      Math.min(64, Math.floor(this.options.maxToolCallsTotal ?? 16)),
    );
    let completedToolCalls: number = 0;
    for (let round: number = 0; round <= maxToolRounds; round += 1) {
      const response: LlmCompletionResponse = await this.request(conversation, tools, maxOutputTokens);
      if (response.toolCalls.length === 0) return response.content;
      if (completedToolCalls + response.toolCalls.length > maxToolCallsTotal) {
        throw new LlmProviderError('LLM provider exceeded the total tool-call limit');
      }
      if (round === maxToolRounds) break;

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
    throw new LlmProviderError('LLM provider exceeded the maximum tool-calling rounds');
  }

  private async request(
    messages: readonly LlmCompletionMessage[],
    tools: readonly LlmToolDefinition[] = [],
    maxOutputTokens: number = this.options.maxOutputTokens,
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
    try {
      response = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(requestBody),
      });
    } catch (error: unknown) {
      const message: string = error instanceof Error ? error.message : String(error);
      throw new LlmProviderError(`LLM request failed: ${message}`);
    }

    const text: string = await response.text();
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
      throw new LlmProviderError('LLM provider returned an empty chat message');
    }
    return { content, toolCalls };
  }
}
