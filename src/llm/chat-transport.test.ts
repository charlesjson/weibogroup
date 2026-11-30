import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createLlmTransport } from './chat-transport.js';
import type { LlmCompletionMessage, LlmToolDefinition } from './chat-types.js';

const tool: LlmToolDefinition = {
  type: 'function',
  function: {
    name: 'search_chat_messages',
    description: 'Search messages',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
};

describe('LLM transport seam', () => {
  test('routes protocols, endpoints, headers, and wire bodies together', () => {
    const openAi: ReturnType<typeof createLlmTransport> = createLlmTransport({
      provider: 'openai',
      protocol: 'responses',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      effort: 'high',
    });
    assert.equal(openAi.protocol, 'responses');
    assert.equal(openAi.operation, 'Responses completion');
    assert.equal(openAi.endpoint.toString(), 'https://api.openai.com/v1/responses');
    assert.deepEqual(openAi.headers('openai-key'), {
      'content-type': 'application/json',
      authorization: 'Bearer openai-key',
    });
    assert.deepEqual(openAi.requestBody([{ role: 'user', content: 'Hello' }], [], 400), {
      model: 'gpt-4o-mini',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hello' }] }],
      max_output_tokens: 400,
      reasoning: { effort: 'high' },
    });

    const deepSeekPro: ReturnType<typeof createLlmTransport> = createLlmTransport({
      provider: 'deepseek',
      protocol: 'responses',
      baseUrl: 'https://api.deepseek.com/',
      model: 'deepseek-v4-pro',
    });
    assert.equal(deepSeekPro.protocol, 'responses');
    assert.equal(deepSeekPro.operation, 'Responses completion');
    assert.equal(deepSeekPro.endpoint.toString(), 'https://api.deepseek.com/responses');
    assert.deepEqual(deepSeekPro.headers('deepseek-key'), {
      'content-type': 'application/json',
      authorization: 'Bearer deepseek-key',
    });

    const anthropic: ReturnType<typeof createLlmTransport> = createLlmTransport({
      provider: 'opencodego',
      protocol: 'anthropic-messages',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      model: 'qwen3.8-max',
    });
    assert.equal(anthropic.protocol, 'anthropic-messages');
    assert.equal(anthropic.operation, 'Anthropic message completion');
    assert.equal(anthropic.endpoint.toString(), 'https://opencode.ai/zen/go/v1/messages');
    assert.deepEqual(anthropic.headers('go-key'), {
      'content-type': 'application/json',
      'x-api-key': 'go-key',
      'anthropic-version': '2023-06-01',
    });
  });

  test('normalizes DeepSeek Responses tool continuation metadata', () => {
    const transport: ReturnType<typeof createLlmTransport> = createLlmTransport({
      provider: 'deepseek',
      protocol: 'responses',
      baseUrl: 'https://api.deepseek.com',
      model: 'opencode-go/deepseek-v4-flash',
    });
    const messages: LlmCompletionMessage[] = [
      { role: 'user', content: 'Find evidence.' },
      {
        role: 'assistant',
        content: '',
        responsesOutput: [
          {
            type: 'reasoning',
            id: 'reasoning-1',
            summary: [{ type: 'summary_text', text: 'unsupported' }],
            encrypted_content: 'unsupported',
          },
          { type: 'function_call', call_id: 'call-1', name: tool.function.name, arguments: '{}' },
        ],
      },
      { role: 'tool', content: 'evidence', tool_call_id: 'call-1' },
    ];
    assert.deepEqual(transport.requestBody(messages, [tool], 400), {
      model: 'deepseek-v4-flash',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'Find evidence.' }] },
        { type: 'function_call', call_id: 'call-1', name: tool.function.name, arguments: '{}' },
        { type: 'function_call_output', call_id: 'call-1', output: 'evidence' },
      ],
      max_output_tokens: 400,
      tools: [
        {
          type: 'function',
          name: tool.function.name,
          description: tool.function.description,
          parameters: tool.function.parameters,
        },
      ],
    });
  });

  test('normalizes parser termination across all protocols', () => {
    const responses: ReturnType<typeof createLlmTransport> = createLlmTransport({
      protocol: 'responses',
      baseUrl: 'https://llm.example/v1',
      model: 'responses-model',
    });
    assert.equal(
      responses.parseResponse({
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'partial' }] }],
      }).finishReason,
      'length',
    );

    const chat: ReturnType<typeof createLlmTransport> = createLlmTransport({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'chat-model',
    });
    const chatResponse: ReturnType<typeof chat.parseResponse> = chat.parseResponse({
      choices: [
        {
          finish_reason: 'length',
          message: { role: 'assistant', content: 'partial', reasoning_content: 'thinking' },
        },
      ],
    });
    assert.equal(chatResponse.finishReason, 'length');
    assert.equal(chatResponse.reasoningContent, 'thinking');

    const anthropic: ReturnType<typeof createLlmTransport> = createLlmTransport({
      protocol: 'anthropic-messages',
      baseUrl: 'https://llm.example/v1',
      model: 'anthropic-model',
    });
    assert.equal(
      anthropic.parseResponse({
        stop_reason: 'max_tokens',
        content: [{ type: 'text', text: 'partial' }],
      }).finishReason,
      'length',
    );
  });
});
