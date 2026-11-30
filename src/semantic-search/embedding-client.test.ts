import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { EmbeddingProviderError, OpenAiEmbeddingClient } from './embedding-client.js';

function vector(value: number): number[] {
  return Array.from({ length: 1536 }, (_, index) => (index === 0 ? value : 0));
}

describe('OpenAiEmbeddingClient', () => {
  test('sends a typed OpenAI-compatible batch request and restores provider index order', async () => {
    let requestUrl: string = '';
    let requestInit: RequestInit | undefined;
    const client: OpenAiEmbeddingClient = new OpenAiEmbeddingClient({
      baseUrl: 'https://embeddings.example/v1/',
      apiKey: 'secret',
      model: 'embedding-model',
      dimensions: 1536,
      timeoutMs: 5000,
      fetch: async (input, init) => {
        requestUrl = String(input);
        requestInit = init;
        return new Response(
          JSON.stringify({
            data: [
              { index: 1, embedding: vector(2) },
              { index: 0, embedding: vector(1) },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const result: number[][] = await client.embed(['first', 'second']);
    assert.equal(requestUrl, 'https://embeddings.example/v1/embeddings');
    assert.equal((requestInit?.headers as Record<string, string>).authorization, 'Bearer secret');
    assert.deepEqual(JSON.parse(String(requestInit?.body)), {
      model: 'embedding-model',
      input: ['first', 'second'],
      dimensions: 1536,
      encoding_format: 'float',
    });
    assert.equal(result[0]?.[0], 1);
    assert.equal(result[1]?.[0], 2);
  });

  test('rejects malformed, wrong-dimension and zero-vector responses', async () => {
    for (const body of [
      { data: [{ index: 0, embedding: [1] }] },
      { data: [{ index: 0, embedding: Array.from({ length: 1536 }, () => 0) }] },
      { data: [{ index: 4, embedding: vector(1) }] },
    ]) {
      const client: OpenAiEmbeddingClient = new OpenAiEmbeddingClient({
        baseUrl: 'https://embeddings.example/v1',
        model: 'model',
        dimensions: 1536,
        timeoutMs: 5000,
        fetch: async () => new Response(JSON.stringify(body), { status: 200 }),
      });
      await assert.rejects(() => client.embed(['input']), EmbeddingProviderError);
    }
  });

  test('returns bounded provider errors without requiring an API key', async () => {
    const client: OpenAiEmbeddingClient = new OpenAiEmbeddingClient({
      baseUrl: 'http://localhost:11434/v1/embeddings',
      model: 'model',
      dimensions: 1536,
      timeoutMs: 5000,
      fetch: async (_input, init) => {
        assert.equal('authorization' in (init?.headers as Record<string, string>), false);
        return new Response('provider unavailable', { status: 503 });
      },
    });
    await assert.rejects(
      () => client.embed(['input']),
      (error: unknown) =>
        error instanceof EmbeddingProviderError &&
        error.statusCode === 503 &&
        /provider unavailable/.test(error.message),
    );
  });
});
