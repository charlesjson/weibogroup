import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  OpenAiChatClient,
  LlmProviderError,
  type LlmChatMessage,
  type LlmToolCall,
  type LlmToolDefinition,
} from './chat-client.js';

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
      baseUrl: 'https://llm.example/v1', model: 'model', maxOutputTokens: 400,
      fetch: async (): Promise<Response> => new Response('overloaded', { status: 503 }),
    });
    await assert.rejects(
      () => failingClient.complete([{ role: 'user', content: 'hello' }]),
      (error: unknown) => error instanceof LlmProviderError
        && error.statusCode === 503
        && /overloaded/.test(error.message),
    );

    const malformedClient: OpenAiChatClient = new OpenAiChatClient({
      baseUrl: 'https://llm.example/v1', model: 'model', maxOutputTokens: 400,
      fetch: async (): Promise<Response> => new Response(JSON.stringify({ choices: [] }), { status: 200 }),
    });
    await assert.rejects(() => malformedClient.complete([{ role: 'user', content: 'hello' }]), LlmProviderError);
  });

  test('executes provider tool calls and resumes with the tool result', async () => {
    let requestCount: number = 0;
    const requests: Array<Record<string, unknown>> = [];
    const tool: LlmToolDefinition = {
      type: 'function',
      function: {
        name: 'search_chat_messages',
        description: 'Search messages',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
      },
    };
    const client: OpenAiChatClient = new OpenAiChatClient({
      baseUrl: 'https://llm.example/v1', model: 'model', maxOutputTokens: 400,
      fetch: async (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        requestCount += 1;
        const body: Record<string, unknown> = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push(body);
        const responseBody: Record<string, unknown> = requestCount === 1
          ? {
            choices: [{ message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'call-1', type: 'function',
                function: { name: 'search_chat_messages', arguments: '{"sender":"甲"}' },
              }],
            } }],
          }
          : { choices: [{ message: { role: 'assistant', content: '已根据检索结果总结。' } }] };
        return new Response(JSON.stringify(responseBody), { status: 200 });
      },
    });

    const calls: LlmToolCall[] = [];
    const result: string = await client.completeWithTools(
      [{ role: 'user', content: '总结甲的发言' }],
      [tool],
      async (call: LlmToolCall): Promise<string> => {
        calls.push(call);
        return JSON.stringify({ messages: [{ messageId: 'm-1', senderName: '甲', content: '已完成' }] });
      },
    );

    assert.equal(result, '已根据检索结果总结。');
    assert.equal(requestCount, 2);
    assert.equal(calls[0]?.function.name, 'search_chat_messages');
    assert.equal(requests[0]?.tool_choice, 'auto');
    assert.deepEqual(requests[0]?.tools, [tool]);
    const secondMessages: unknown[] = requests[1]?.messages as unknown[];
    assert.equal((secondMessages.at(-1) as { role: string }).role, 'tool');
    assert.equal((secondMessages.at(-1) as { tool_call_id: string }).tool_call_id, 'call-1');
  });

  test('rejects a parallel tool-call batch before it can exceed the total call budget', async () => {
    const tool: LlmToolDefinition = {
      type: 'function',
      function: {
        name: 'search_chat_messages',
        description: 'Search messages',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
      },
    };
    let executionCount: number = 0;
    const client: OpenAiChatClient = new OpenAiChatClient({
      baseUrl: 'https://llm.example/v1',
      model: 'model',
      maxOutputTokens: 400,
      maxToolCallsTotal: 2,
      fetch: async (): Promise<Response> => new Response(JSON.stringify({
        choices: [{ message: {
          role: 'assistant',
          content: null,
          tool_calls: [1, 2, 3].map((index: number) => ({
            id: `call-${index}`,
            type: 'function',
            function: { name: 'search_chat_messages', arguments: '{}' },
          })),
        } }],
      }), { status: 200 }),
    });

    await assert.rejects(
      () => client.completeWithTools(
        [{ role: 'user', content: '检索' }],
        [tool],
        async (): Promise<string> => {
          executionCount += 1;
          return '{}';
        },
      ),
      (error: unknown) => error instanceof LlmProviderError
        && /total tool-call limit/u.test(error.message),
    );
    assert.equal(executionCount, 0);
  });
});
