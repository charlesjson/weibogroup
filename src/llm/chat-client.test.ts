import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { OpenAiChatClient, LlmProviderError, type LlmChatMessage } from './chat-client.js';

describe('OpenAiChatClient', () => {
  test('sends an OpenAI-compatible chat completion request', async () => {
    let requestUrl: string = '';
    let requestInit: RequestInit | undefined;
    const messages: LlmChatMessage[] = [
      { role: 'system', content: 'You are concise.' },
      { role: 'user', content: 'Summarize this.' },
    ];
    const client: OpenAiChatClient = new OpenAiChatClient({
      baseUrl: 'https://llm.example/v1/',
      apiKey: 'secret',
      model: 'chat-model',
      timeoutMs: 5000,
      maxOutputTokens: 400,
      fetch: async (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        requestUrl = String(input);
        requestInit = init;
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'A concise answer.' } }],
        }), { status: 200 });
      },
    });

    const result: string = await client.complete(messages);

    assert.equal(requestUrl, 'https://llm.example/v1/chat/completions');
    assert.equal((requestInit?.headers as Record<string, string>).authorization, 'Bearer secret');
    assert.deepEqual(JSON.parse(String(requestInit?.body)), {
      model: 'chat-model',
      messages,
      temperature: 0.2,
      max_tokens: 400,
    });
    assert.equal(result, 'A concise answer.');
  });

  test('rejects provider failures and malformed responses', async () => {
    const failingClient: OpenAiChatClient = new OpenAiChatClient({
      baseUrl: 'https://llm.example/v1', model: 'model', timeoutMs: 5000, maxOutputTokens: 400,
      fetch: async (): Promise<Response> => new Response('overloaded', { status: 503 }),
    });
    await assert.rejects(
      () => failingClient.complete([{ role: 'user', content: 'hello' }]),
      (error: unknown) => error instanceof LlmProviderError
        && error.statusCode === 503
        && /overloaded/.test(error.message),
    );

    const malformedClient: OpenAiChatClient = new OpenAiChatClient({
      baseUrl: 'https://llm.example/v1', model: 'model', timeoutMs: 5000, maxOutputTokens: 400,
      fetch: async (): Promise<Response> => new Response(JSON.stringify({ choices: [] }), { status: 200 }),
    });
    await assert.rejects(() => malformedClient.complete([{ role: 'user', content: 'hello' }]), LlmProviderError);
  });
});
