import { isRecord } from '../utils/helpers.js';

export type LlmMessageRole = 'system' | 'user' | 'assistant';

export interface LlmChatMessage {
  role: LlmMessageRole;
  content: string;
}

export interface OpenAiChatClientOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs: number;
  maxOutputTokens: number;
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

function providerErrorDetail(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}

export class OpenAiChatClient {
  private readonly endpoint: URL;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: OpenAiChatClientOptions) {
    this.endpoint = chatCompletionsEndpoint(options.baseUrl);
    this.fetchFn = options.fetch ?? globalThis.fetch;
  }

  async complete(messages: readonly LlmChatMessage[]): Promise<string> {
    if (messages.length === 0) throw new LlmProviderError('chat messages must not be empty');
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;

    let response: Response;
    try {
      response = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.options.model,
          messages,
          temperature: 0.2,
          max_tokens: this.options.maxOutputTokens,
        }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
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
    const content: unknown = isRecord(message) ? message.content : undefined;
    if (typeof content !== 'string' || !content.trim()) {
      throw new LlmProviderError('LLM provider returned an empty chat message');
    }
    return content.trim();
  }
}
