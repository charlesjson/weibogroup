import { isRecord } from '../utils/helpers.js';

export interface EmbeddingProvider {
  embed(inputs: string[]): Promise<number[][]>;
}

export interface OpenAiEmbeddingClientOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  dimensions: number;
  timeoutMs: number;
  fetch?: typeof fetch;
}

export class EmbeddingProviderError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = 'EmbeddingProviderError';
  }
}

function embeddingsEndpoint(baseUrl: string): URL {
  const url: URL = new URL(baseUrl);
  const normalizedPath: string = url.pathname.replace(/\/+$/, '');
  url.pathname = normalizedPath.endsWith('/embeddings')
    ? normalizedPath
    : `${normalizedPath}/embeddings`.replace(/^\/+/, '/');
  return url;
}

function parseEmbedding(value: unknown, dimensions: number, index: number): number[] {
  if (!Array.isArray(value) || value.length !== dimensions) {
    throw new EmbeddingProviderError(
      `embedding ${index} has ${Array.isArray(value) ? value.length : 'invalid'} dimensions; expected ${dimensions}`,
    );
  }
  const embedding: number[] = value.map((entry) => (typeof entry === 'number' ? entry : Number.NaN));
  if (!embedding.every(Number.isFinite)) {
    throw new EmbeddingProviderError(`embedding ${index} contains a non-finite value`);
  }
  if (!embedding.some((entry) => entry !== 0)) {
    throw new EmbeddingProviderError(`embedding ${index} is a zero vector`);
  }
  return embedding;
}

export class OpenAiEmbeddingClient implements EmbeddingProvider {
  private readonly endpoint: URL;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: OpenAiEmbeddingClientOptions) {
    this.endpoint = embeddingsEndpoint(options.baseUrl);
    this.fetchFn = options.fetch ?? globalThis.fetch;
  }

  async embed(inputs: string[]): Promise<number[][]> {
    if (inputs.length === 0) return [];
    if (inputs.some((input) => !input.trim())) {
      throw new EmbeddingProviderError('embedding inputs must not be blank');
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;

    let response: Response;
    try {
      response = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.options.model,
          input: inputs,
          dimensions: this.options.dimensions,
          encoding_format: 'float',
        }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch (error: unknown) {
      throw new EmbeddingProviderError(
        `embedding request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const text: string = await response.text();
    if (!response.ok) {
      const detail: string = text.replace(/\s+/g, ' ').trim().slice(0, 300);
      throw new EmbeddingProviderError(
        `embedding provider returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
        response.status,
      );
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new EmbeddingProviderError('embedding provider returned invalid JSON');
    }
    if (!isRecord(body) || !Array.isArray(body.data) || body.data.length !== inputs.length) {
      throw new EmbeddingProviderError('embedding provider returned an invalid data array');
    }

    const results: Array<number[] | undefined> = Array.from({ length: inputs.length });
    for (const entry of body.data) {
      if (!isRecord(entry) || !Number.isInteger(entry.index)) {
        throw new EmbeddingProviderError('embedding provider returned an invalid item index');
      }
      const index = entry.index as number;
      if (index < 0 || index >= inputs.length || results[index] !== undefined) {
        throw new EmbeddingProviderError(
          `embedding provider returned duplicate or out-of-range index ${index}`,
        );
      }
      results[index] = parseEmbedding(entry.embedding, this.options.dimensions, index);
    }
    if (results.some((entry) => entry === undefined)) {
      throw new EmbeddingProviderError('embedding provider omitted one or more input embeddings');
    }
    return results as number[][];
  }
}
