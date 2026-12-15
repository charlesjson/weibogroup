import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  listOpenAiCompatibleModels,
  llmTransportErrorCode,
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
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1/',
      apiKey: 'secret',
      model: 'chat-model',
      maxOutputTokens: 400,
      fetch: async (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        requestUrl = String(input);
        requestInit = init;
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'A concise answer.' } }],
          }),
          { status: 200 },
        );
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

  test('sends OpenCode Go Responses requests with the API model id', async () => {
    let requestUrl: string = '';
    let requestInit: RequestInit | undefined;
    const client: OpenAiChatClient = new OpenAiChatClient({
      provider: 'opencodego',
      protocol: 'responses',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      apiKey: 'secret',
      model: 'opencode-go/gpt-5.6-luna',
      effort: 'high',
      maxOutputTokens: 400,
      fetch: async (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        requestUrl = String(input);
        requestInit = init;
        return new Response(
          JSON.stringify({
            output: [
              {
                type: 'message',
                content: [{ type: 'output_text', text: 'Responses answer.' }],
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const result: string = await client.complete([{ role: 'user', content: 'Summarize this.' }]);

    assert.equal(requestUrl, 'https://opencode.ai/zen/go/v1/responses');
    assert.equal((requestInit?.headers as Record<string, string>).authorization, 'Bearer secret');
    assert.deepEqual(JSON.parse(String(requestInit?.body)), {
      model: 'gpt-5.6-luna',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Summarize this.' }] }],
      max_output_tokens: 400,
      reasoning: { effort: 'high', summary: 'auto' },
    });
    assert.equal(result, 'Responses answer.');
  });

  test('sends DeepSeek V4 Flash requests through Responses', async () => {
    let requestUrl: string = '';
    let requestInit: RequestInit | undefined;
    const client: OpenAiChatClient = new OpenAiChatClient({
      provider: 'deepseek',
      protocol: 'responses',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'secret',
      model: 'opencode-go/deepseek-v4-flash',
      maxOutputTokens: 400,
      fetch: async (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        requestUrl = String(input);
        requestInit = init;
        return new Response(
          JSON.stringify({
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'DeepSeek answer.' }] }],
          }),
          { status: 200 },
        );
      },
    });

    const result: string = await client.complete([
      { role: 'system', content: 'You are concise.' },
      { role: 'user', content: 'Summarize this.' },
    ]);

    assert.equal(requestUrl, 'https://api.deepseek.com/responses');
    assert.equal((requestInit?.headers as Record<string, string>).authorization, 'Bearer secret');
    assert.deepEqual(JSON.parse(String(requestInit?.body)), {
      model: 'deepseek-v4-flash',
      input: [
        { role: 'system', content: [{ type: 'input_text', text: 'You are concise.' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'Summarize this.' }] },
      ],
      max_output_tokens: 400,
    });
    assert.equal(result, 'DeepSeek answer.');
  });

  test('sends DeepSeek V4 Pro requests through Responses', async () => {
    let requestUrl: string = '';
    let requestInit: RequestInit | undefined;
    const client: OpenAiChatClient = new OpenAiChatClient({
      provider: 'deepseek',
      protocol: 'responses',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'secret',
      model: 'deepseek-v4-pro',
      effort: 'high',
      maxOutputTokens: 400,
      fetch: async (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        requestUrl = String(input);
        requestInit = init;
        return new Response(
          JSON.stringify({
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'DeepSeek Pro answer.' }] }],
          }),
          { status: 200 },
        );
      },
    });

    const result: string = await client.complete([{ role: 'user', content: 'Summarize this.' }]);

    assert.equal(requestUrl, 'https://api.deepseek.com/responses');
    assert.equal((requestInit?.headers as Record<string, string>).authorization, 'Bearer secret');
    assert.deepEqual(JSON.parse(String(requestInit?.body)), {
      model: 'deepseek-v4-pro',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Summarize this.' }] }],
      max_output_tokens: 400,
      reasoning: { effort: 'high' },
    });
    assert.equal(result, 'DeepSeek Pro answer.');
  });

  test('converts OpenCode Go Responses function calls into the next input', async () => {
    const requests: Array<Record<string, unknown>> = [];
    let requestCount: number = 0;
    const tool: LlmToolDefinition = {
      type: 'function',
      function: {
        name: 'search_chat_messages',
        description: 'Search messages',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
      },
    };
    const client: OpenAiChatClient = new OpenAiChatClient({
      provider: 'opencodego',
      protocol: 'responses',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      model: 'gpt-5.6-luna',
      maxOutputTokens: 400,
      fetch: async (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        requestCount += 1;
        requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        const responseBody: Record<string, unknown> =
          requestCount === 1
            ? {
                output: [
                  { type: 'reasoning', id: 'reasoning-1', summary: [] },
                  {
                    type: 'function_call',
                    call_id: 'call-1',
                    name: 'search_chat_messages',
                    arguments: '{"sender":"甲"}',
                  },
                ],
              }
            : {
                output: [
                  { type: 'message', content: [{ type: 'output_text', text: 'Responses tool answer.' }] },
                ],
              };
        return new Response(JSON.stringify(responseBody), { status: 200 });
      },
    });

    const result: string = await client.completeWithTools(
      [{ role: 'user', content: 'Summarize 甲.' }],
      [tool],
      async (): Promise<string> => 'tool-result',
    );

    assert.equal(result, 'Responses tool answer.');
    assert.deepEqual((requests[1]?.input as unknown[]).slice(-3), [
      { type: 'reasoning', id: 'reasoning-1', summary: [] },
      {
        type: 'function_call',
        call_id: 'call-1',
        name: 'search_chat_messages',
        arguments: '{"sender":"甲"}',
      },
      { type: 'function_call_output', call_id: 'call-1', output: 'tool-result' },
    ]);
  });

  test('omits unsupported reasoning metadata when DeepSeek Responses resumes a tool call', async () => {
    const requests: Array<Record<string, unknown>> = [];
    let requestCount: number = 0;
    const tool: LlmToolDefinition = {
      type: 'function',
      function: {
        name: 'search_chat_messages',
        description: 'Search messages',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
      },
    };
    const client: OpenAiChatClient = new OpenAiChatClient({
      provider: 'deepseek',
      protocol: 'responses',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-v4-pro',
      maxOutputTokens: 400,
      fetch: async (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        requestCount += 1;
        requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify(
            requestCount === 1
              ? {
                  output: [
                    {
                      type: 'reasoning',
                      id: 'reasoning-1',
                      summary: [{ type: 'summary_text', text: 'internal summary' }],
                      encrypted_content: 'unsupported',
                    },
                    {
                      type: 'reasoning',
                      id: 'reasoning-2',
                      content: [{ type: 'reasoning_text', text: 'supported reasoning' }],
                      summary: [],
                      encrypted_content: 'unsupported',
                    },
                    {
                      type: 'function_call',
                      call_id: 'call-1',
                      name: 'search_chat_messages',
                      arguments: '{}',
                    },
                  ],
                }
              : {
                  output: [
                    { type: 'message', content: [{ type: 'output_text', text: 'DeepSeek tool answer.' }] },
                  ],
                },
          ),
          { status: 200 },
        );
      },
    });

    const result: string = await client.completeWithTools(
      [{ role: 'user', content: 'Summarize the evidence.' }],
      [tool],
      async (): Promise<string> => 'tool-result',
    );

    assert.equal(result, 'DeepSeek tool answer.');
    assert.deepEqual((requests[1]?.input as unknown[]).slice(-3), [
      {
        type: 'reasoning',
        id: 'reasoning-2',
        content: [{ type: 'reasoning_text', text: 'supported reasoning' }],
      },
      { type: 'function_call', call_id: 'call-1', name: 'search_chat_messages', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call-1', output: 'tool-result' },
    ]);
  });

  test('sends OpenCode Go Anthropic messages and resumes tool calls', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const requestHeaders: Array<Headers> = [];
    let requestCount: number = 0;
    const tool: LlmToolDefinition = {
      type: 'function',
      function: {
        name: 'search_chat_messages',
        description: 'Search messages',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
      },
    };
    const client: OpenAiChatClient = new OpenAiChatClient({
      provider: 'opencodego',
      protocol: 'anthropic-messages',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      apiKey: 'secret',
      model: 'qwen3.8-max',
      maxOutputTokens: 400,
      fetch: async (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        requestCount += 1;
        requestHeaders.push(new Headers(init?.headers));
        requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        const responseBody: Record<string, unknown> =
          requestCount === 1
            ? {
                content: [
                  { type: 'tool_use', id: 'tool-1', name: 'search_chat_messages', input: { sender: '甲' } },
                ],
              }
            : { content: [{ type: 'text', text: 'Anthropic answer.' }] };
        return new Response(JSON.stringify(responseBody), { status: 200 });
      },
    });

    const result: string = await client.completeWithTools(
      [{ role: 'user', content: 'Summarize 甲.' }],
      [tool],
      async (): Promise<string> => JSON.stringify({ messages: [{ messageId: 'm-1' }] }),
    );

    assert.equal(result, 'Anthropic answer.');
    assert.equal(requestCount, 2);
    assert.equal(requestHeaders[0]?.get('x-api-key'), 'secret');
    assert.equal(requestHeaders[0]?.get('anthropic-version'), '2023-06-01');
    assert.equal(requestHeaders[0]?.get('authorization'), null);
    assert.deepEqual(requests[0], {
      model: 'qwen3.8-max',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize 甲.' }] }],
      max_tokens: 400,
      temperature: 0.2,
      tools: [
        {
          name: 'search_chat_messages',
          description: 'Search messages',
          input_schema: { type: 'object', additionalProperties: false, properties: {} },
        },
      ],
    });
    const secondMessages = requests[1]?.messages as Array<{ role: string; content: unknown[] }>;
    assert.deepEqual(secondMessages[1], {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tool-1', name: 'search_chat_messages', input: { sender: '甲' } }],
    });
    assert.deepEqual(secondMessages[2], {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'tool-1',
          content: JSON.stringify({ messages: [{ messageId: 'm-1' }] }),
        },
      ],
    });
  });

  test('rejects provider failures and malformed responses', async () => {
    const failingClient: OpenAiChatClient = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'model',
      maxOutputTokens: 400,
      fetch: async (): Promise<Response> => new Response('overloaded', { status: 503 }),
    });
    await assert.rejects(
      () => failingClient.complete([{ role: 'user', content: 'hello' }]),
      (error: unknown) =>
        error instanceof LlmProviderError && error.statusCode === 503 && /overloaded/.test(error.message),
    );

    const malformedClient: OpenAiChatClient = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'model',
      maxOutputTokens: 400,
      fetch: async (): Promise<Response> => new Response(JSON.stringify({ choices: [] }), { status: 200 }),
    });
    await assert.rejects(
      () => malformedClient.complete([{ role: 'user', content: 'hello' }]),
      LlmProviderError,
    );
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
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'model',
      maxOutputTokens: 400,
      fetch: async (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        requestCount += 1;
        const body: Record<string, unknown> = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push(body);
        const responseBody: Record<string, unknown> =
          requestCount === 1
            ? {
                choices: [
                  {
                    message: {
                      role: 'assistant',
                      content: null,
                      tool_calls: [
                        {
                          id: 'call-1',
                          type: 'function',
                          function: { name: 'search_chat_messages', arguments: '{"sender":"甲"}' },
                        },
                      ],
                    },
                  },
                ],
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

  test('replays DeepSeek V4 Pro reasoning content when an explicit legacy Chat Completions profile is used', async () => {
    const requests: Array<Record<string, unknown>> = [];
    let requestCount: number = 0;
    const tool: LlmToolDefinition = {
      type: 'function',
      function: {
        name: 'search_chat_messages',
        description: 'Search messages',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
      },
    };
    const client: OpenAiChatClient = new OpenAiChatClient({
      provider: 'deepseek',
      protocol: 'chat-completions',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-v4-pro',
      maxOutputTokens: 100_000,
      fetch: async (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        requestCount += 1;
        requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify(
            requestCount === 1
              ? {
                  choices: [
                    {
                      finish_reason: 'tool_calls',
                      message: {
                        role: 'assistant',
                        content: '',
                        reasoning_content: '需要先检索群聊证据。',
                        tool_calls: [
                          {
                            id: 'call-1',
                            type: 'function',
                            function: { name: 'search_chat_messages', arguments: '{"query":"养生"}' },
                          },
                        ],
                      },
                    },
                  ],
                }
              : {
                  choices: [
                    {
                      finish_reason: 'stop',
                      message: { role: 'assistant', content: '完整回答。' },
                    },
                  ],
                },
          ),
          { status: 200 },
        );
      },
    });

    assert.equal(
      await client.completeWithTools(
        [{ role: 'user', content: '总结群里的养生内容' }],
        [tool],
        async (): Promise<string> => '{"messages":[]}',
      ),
      '完整回答。',
    );
    const secondMessages = requests[1]?.messages as Array<Record<string, unknown>>;
    assert.equal(secondMessages[1]?.role, 'assistant');
    assert.equal(secondMessages[1]?.reasoning_content, '需要先检索群聊证据。');
  });

  test('degrades to a final answer instead of throwing when the total call budget is exceeded', async () => {
    const tool: LlmToolDefinition = {
      type: 'function',
      function: {
        name: 'search_chat_messages',
        description: 'Search messages',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
      },
    };
    let requestCount: number = 0;
    let executionCount: number = 0;
    const client: OpenAiChatClient = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'model',
      maxOutputTokens: 400,
      maxToolCallsTotal: 2,
      fetch: async (): Promise<Response> => {
        requestCount += 1;
        const responseBody: Record<string, unknown> =
          requestCount === 1
            ? {
                choices: [
                  {
                    message: {
                      role: 'assistant',
                      content: null,
                      tool_calls: [1, 2, 3].map((index: number) => ({
                        id: `call-${index}`,
                        type: 'function',
                        function: { name: 'search_chat_messages', arguments: '{}' },
                      })),
                    },
                  },
                ],
              }
            : { choices: [{ message: { role: 'assistant', content: '基于已有证据的回答' } }] };
        return new Response(JSON.stringify(responseBody), { status: 200 });
      },
    });

    const result: string = await client.completeWithTools(
      [{ role: 'user', content: '检索' }],
      [tool],
      async (): Promise<string> => {
        executionCount += 1;
        return '{}';
      },
    );

    assert.equal(result, '基于已有证据的回答');
    assert.equal(executionCount, 0);
    assert.ok(requestCount >= 2, 'a degradation final call is made without tools');
  });

  test('returns a bounded partial-evidence notice when degradation also gets no answer', async () => {
    const tool: LlmToolDefinition = {
      type: 'function',
      function: {
        name: 'search_chat_messages',
        description: 'Search messages',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
      },
    };
    const client: OpenAiChatClient = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'model',
      maxOutputTokens: 400,
      maxToolRounds: 0,
      maxToolCallsTotal: 1,
      fetch: async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'call-1',
                      type: 'function',
                      function: { name: 'search_chat_messages', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        ),
    });

    const result: string = await client.completeWithTools(
      [{ role: 'user', content: '检索' }],
      [tool],
      async (): Promise<string> => '{}',
    );

    assert.match(result, /安全保护/u);
  });

  test('uses elapsed time instead of a fixed call count when configured for open-ended tool paging', async () => {
    const tool: LlmToolDefinition = {
      type: 'function',
      function: {
        name: 'search_chat_messages',
        description: 'Search messages',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
      },
    };
    let executionCount: number = 0;
    let safetyPrompt: string = '';
    const client: OpenAiChatClient = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'model',
      maxOutputTokens: 400,
      maxToolLoopDurationMs: 1,
      fetch: async (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        const body = JSON.parse(String(init?.body)) as { tools?: unknown[] };
        if (!body.tools) {
          safetyPrompt = String(
            (body as { messages?: Array<{ content?: string }> }).messages?.at(-1)?.content ?? '',
          );
          return new Response(
            JSON.stringify({
              choices: [{ message: { role: 'assistant', content: '时间保护后的回答' } }],
            }),
            { status: 200 },
          );
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '未经安全披露的部分草稿',
                  tool_calls: [
                    {
                      id: 'call-after-deadline',
                      type: 'function',
                      function: { name: 'search_chat_messages', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const result: string = await client.completeWithTools(
      [{ role: 'user', content: '继续检索直到完成' }],
      [tool],
      async (): Promise<string> => {
        executionCount += 1;
        return '{}';
      },
    );

    assert.equal(result, '时间保护后的回答');
    assert.equal(executionCount, 0);
    assert.match(safetyPrompt, /时间安全保护|资源或时间安全保护/u);
  });

  test('retries with a larger budget when the provider returns empty content without tool calls', async () => {
    let requestCount: number = 0;
    const tokenBudgets: number[] = [];
    const client: OpenAiChatClient = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'model',
      maxOutputTokens: 1_600,
      waitForProviderResponse: true,
      maxRetries: 3,
      retryDelayMs: 0,
      fetch: async (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        requestCount += 1;
        const body: Record<string, unknown> = JSON.parse(String(init?.body)) as Record<string, unknown>;
        tokenBudgets.push(body.max_tokens as number);
        return new Response(
          JSON.stringify(
            requestCount < 4
              ? { choices: [{ message: { role: 'assistant', content: '', finish_reason: 'length' } }] }
              : { choices: [{ message: { role: 'assistant', content: '最终回答', finish_reason: 'stop' } }] },
          ),
          { status: 200 },
        );
      },
    });

    const result: string = await client.complete([{ role: 'user', content: '总结' }], 400);

    assert.equal(result, '最终回答');
    assert.equal(requestCount, 4);
    assert.deepEqual(tokenBudgets, [400, 800, 1600, 1600]);
  });

  test('still rejects empty content when every retry is empty', async () => {
    const client: OpenAiChatClient = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'model',
      maxOutputTokens: 400,
      fetch: async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: '', finish_reason: 'length' } }],
          }),
          { status: 200 },
        ),
    });

    await assert.rejects(
      () => client.complete([{ role: 'user', content: '总结' }]),
      (error: unknown) => error instanceof LlmProviderError && /empty chat message/u.test(error.message),
    );
  });

  test('rejects non-empty content when the provider reports a length cutoff', async () => {
    const client: OpenAiChatClient = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'model',
      maxOutputTokens: 100_000,
      fetch: async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content: '七大话题：第一项写到一半，与群内' },
                finish_reason: 'length',
              },
            ],
          }),
          { status: 200 },
        ),
    });

    await assert.rejects(
      () => client.complete([{ role: 'user', content: '总结' }]),
      (error: unknown) =>
        error instanceof LlmProviderError &&
        error.code === 'LLM_PROVIDER_OUTPUT_TRUNCATED' &&
        llmTransportErrorCode(error) === 'LLM_PROVIDER_OUTPUT_TRUNCATED',
    );
  });

  test('does not turn a truncated tool-degradation response into a successful notice', async () => {
    let requestCount: number = 0;
    const client: OpenAiChatClient = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'model',
      maxOutputTokens: 100_000,
      maxToolRounds: 0,
      fetch: async (): Promise<Response> => {
        requestCount += 1;
        return new Response(
          JSON.stringify(
            requestCount === 1
              ? {
                  choices: [
                    {
                      finish_reason: 'tool_calls',
                      message: {
                        role: 'assistant',
                        content: '',
                        tool_calls: [
                          {
                            id: 'call-1',
                            type: 'function',
                            function: { name: 'search_chat_messages', arguments: '{}' },
                          },
                        ],
                      },
                    },
                  ],
                }
              : {
                  choices: [
                    {
                      finish_reason: 'length',
                      message: { role: 'assistant', content: '工具降级后的半截回答' },
                    },
                  ],
                },
          ),
          { status: 200 },
        );
      },
    });
    const tool: LlmToolDefinition = {
      type: 'function',
      function: {
        name: 'search_chat_messages',
        description: 'Search messages',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
      },
    };

    await assert.rejects(
      () =>
        client.completeWithTools(
          [{ role: 'user', content: '总结' }],
          [tool],
          async (): Promise<string> => '{}',
        ),
      (error: unknown) => error instanceof LlmProviderError && error.code === 'LLM_PROVIDER_OUTPUT_TRUNCATED',
    );
  });

  test('rejects length cutoffs from Responses and Anthropic transports', async () => {
    const responsesClient: OpenAiChatClient = new OpenAiChatClient({
      protocol: 'responses',
      baseUrl: 'https://llm.example/v1',
      model: 'responses-model',
      maxOutputTokens: 100_000,
      fetch: async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            output: [{ type: 'message', content: [{ type: 'output_text', text: '半截回答' }] }],
          }),
          { status: 200 },
        ),
    });
    const anthropicClient: OpenAiChatClient = new OpenAiChatClient({
      protocol: 'anthropic-messages',
      baseUrl: 'https://llm.example/v1',
      model: 'anthropic-model',
      maxOutputTokens: 100_000,
      fetch: async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            stop_reason: 'max_tokens',
            content: [{ type: 'text', text: '半截回答' }],
          }),
          { status: 200 },
        ),
    });

    for (const client of [responsesClient, anthropicClient]) {
      await assert.rejects(
        () => client.complete([{ role: 'user', content: '总结' }]),
        (error: unknown) =>
          error instanceof LlmProviderError && error.code === 'LLM_PROVIDER_OUTPUT_TRUNCATED',
      );
    }
  });

  test('keeps waiting and retries non-HTTP failures until a provider response arrives', async () => {
    let requestCount: number = 0;
    const client: OpenAiChatClient = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'model',
      maxOutputTokens: 400,
      requestTimeoutMs: null,
      waitForProviderResponse: true,
      retryDelayMs: 0,
      fetch: async (): Promise<Response> => {
        requestCount += 1;
        if (requestCount === 1) throw new Error('socket reset');
        await new Promise<void>((resolve) => setTimeout(resolve, 30));
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: '慢但成功的回答' } }],
          }),
          { status: 200 },
        );
      },
    });

    const result: string = await client.complete([{ role: 'user', content: '总结' }]);

    assert.equal(result, '慢但成功的回答');
    assert.equal(requestCount, 2);
  });

  test('stops open-ended waiting only for an explicit provider HTTP error', async () => {
    let requestCount: number = 0;
    const client: OpenAiChatClient = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'model',
      maxOutputTokens: 400,
      requestTimeoutMs: null,
      waitForProviderResponse: true,
      retryDelayMs: 0,
      fetch: async (): Promise<Response> => {
        requestCount += 1;
        const body = new ReadableStream<Uint8Array>({
          start(controller): void {
            controller.enqueue(new TextEncoder().encode('provider rejected the request'));
          },
        });
        return new Response(body, { status: 503 });
      },
    });

    await assert.rejects(
      () => client.complete([{ role: 'user', content: '总结' }]),
      (error: unknown) => error instanceof LlmProviderError && error.statusCode === 503,
    );
    assert.equal(requestCount, 1);
  });

  test('does not retry deterministic protocol or response-size failures', async () => {
    let requestCount: number = 0;
    const client: OpenAiChatClient = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'model',
      maxOutputTokens: 400,
      maxResponseBytes: 10,
      requestTimeoutMs: null,
      waitForProviderResponse: true,
      retryDelayMs: 0,
      fetch: async (): Promise<Response> => {
        requestCount += 1;
        return new Response('0123456789abc', {
          status: 200,
          headers: { 'content-length': '13' },
        });
      },
    });

    await assert.rejects(
      () => client.complete([{ role: 'user', content: '总结' }]),
      (error: unknown) =>
        error instanceof LlmProviderError && error.code === 'LLM_PROVIDER_RESPONSE_TOO_LARGE',
    );
    assert.equal(requestCount, 1);
  });

  test('maps chat timeouts and oversized responses to stable provider errors', async () => {
    const hangingClient: OpenAiChatClient = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'model',
      maxOutputTokens: 400,
      requestTimeoutMs: 20,
      // Deliberately ignore AbortSignal: the shared adapter must still reject
      // the caller at the configured deadline.
      fetch: async (): Promise<Response> => await new Promise<Response>(() => undefined),
    });
    await assert.rejects(
      () => hangingClient.complete([{ role: 'user', content: 'hello' }]),
      (error: unknown) => error instanceof LlmProviderError && error.code === 'LLM_PROVIDER_TIMEOUT',
    );

    const oversizedClient: OpenAiChatClient = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'model',
      maxOutputTokens: 400,
      maxResponseBytes: 10,
      fetch: async (): Promise<Response> =>
        new Response('0123456789abc', {
          status: 200,
          headers: { 'content-length': '13' },
        }),
    });
    await assert.rejects(
      () => oversizedClient.complete([{ role: 'user', content: 'hello' }]),
      (error: unknown) =>
        error instanceof LlmProviderError && error.code === 'LLM_PROVIDER_RESPONSE_TOO_LARGE',
    );
  });

  test('bounds model-list responses with the same transport module', async () => {
    await assert.rejects(
      () =>
        listOpenAiCompatibleModels({
          protocol: 'chat-completions',
          baseUrl: 'https://llm.example/v1',
          apiKey: 'secret',
          requestTimeoutMs: 20,
          maxResponseBytes: 10,
          fetch: async (): Promise<Response> =>
            new Response('{"data":[]}', {
              status: 200,
              headers: { 'content-length': '12' },
            }),
        }),
      (error: unknown) =>
        error instanceof LlmProviderError && error.code === 'LLM_PROVIDER_RESPONSE_TOO_LARGE',
    );
  });

  test('accumulates reasoningContent across tool rounds and replays Anthropic thinking blocks', async () => {
    const requests: Array<Record<string, unknown>> = [];
    let callCount: number = 0;
    const client: OpenAiChatClient = new OpenAiChatClient({
      provider: 'anthropic',
      protocol: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'ant-secret',
      model: 'claude-sonnet-4-20250514',
      effort: 'low',
      reasoningWireMode: 'anthropic_thinking',
      maxOutputTokens: 4096,
      fetch: async (_url, init): Promise<Response> => {
        callCount += 1;
        requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              content: [
                { type: 'thinking', thinking: 'Round 1 thought', signature: 'sig-r1' },
                { type: 'tool_use', id: 'toolu_1', name: 'search_chat_messages', input: { query: 'plan' } },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            content: [
              { type: 'thinking', thinking: 'Round 2 thought', signature: 'sig-r2' },
              { type: 'text', text: 'Final synthesized answer.' },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const result = await client.completeWithToolsDetailed(
      [{ role: 'user', content: 'Check the plan' }],
      [
        {
          type: 'function',
          function: {
            name: 'search_chat_messages',
            description: 'Search messages',
            parameters: { type: 'object', properties: { query: { type: 'string' } } },
          },
        },
      ],
      async () => JSON.stringify({ messages: [] }),
    );
    assert.equal(result.content, 'Final synthesized answer.');
    assert.equal(
      result.reasoningContent,
      '### 检索核验 · search_chat_messages\n\nRound 1 thought\n\n### 综合推理\n\nRound 2 thought',
    );
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0]?.thinking, { type: 'enabled', budget_tokens: 2048 });
    assert.equal('temperature' in (requests[0] ?? {}), false);
    const secondMessages = requests[1]?.messages as Array<{ role: string; content: Array<{ type: string }> }>;
    const assistantTurn = secondMessages.find((m) => m.role === 'assistant');
    assert.equal(assistantTurn?.content[0]?.type, 'thinking');
    assert.equal(assistantTurn?.content[1]?.type, 'tool_use');
  });

  test('lists models without an API key for local providers', async () => {
    let seenAuthHeader: string | undefined;
    const models: string[] = await listOpenAiCompatibleModels({
      protocol: 'chat-completions',
      baseUrl: 'http://127.0.0.1:11434/v1',
      fetch: async (_url, init): Promise<Response> => {
        const headers = init?.headers as Record<string, string> | undefined;
        seenAuthHeader = headers?.authorization;
        return new Response(JSON.stringify({ data: [{ id: 'qwen3:8b' }, { id: 'deepseek-r1:8b' }] }), {
          status: 200,
        });
      },
    });
    assert.equal(seenAuthHeader, undefined);
    assert.deepEqual(models, ['deepseek-r1:8b', 'qwen3:8b']);
  });
});
