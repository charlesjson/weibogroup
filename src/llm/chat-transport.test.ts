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
      reasoning: { effort: 'high', summary: 'auto' },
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

  test('maps reasoning effort and temperature across all protocols and wire modes', () => {
    const messages: LlmCompletionMessage[] = [{ role: 'user', content: 'Analyze this' }];

    // Responses: off omits reasoning and allows custom temperature
    const responsesOff = createLlmTransport({
      provider: 'openai',
      protocol: 'responses',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5',
      effort: 'off',
      reasoningWireMode: 'openai_effort',
      temperature: 0.7,
    });
    assert.deepEqual(responsesOff.requestBody(messages, [], 2048), {
      model: 'gpt-5',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Analyze this' }] }],
      max_output_tokens: 2048,
      temperature: 0.7,
    });

    // Chat completions: openai_effort / gemini_thinking
    const openaiChat = createLlmTransport({
      provider: 'gemini',
      protocol: 'chat-completions',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-2.5-pro',
      effort: 'medium',
      reasoningWireMode: 'gemini_thinking',
      temperature: 0.5,
    });
    assert.deepEqual(openaiChat.requestBody(messages, [], 4096), {
      model: 'gemini-2.5-pro',
      messages,
      max_tokens: 4096,
      reasoning_effort: 'medium',
      temperature: 0.5,
    });

    // Chat completions: deepseek_thinking enabled omits temperature; off sets disabled + temperature
    const deepseekOn = createLlmTransport({
      provider: 'deepseek',
      protocol: 'chat-completions',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-reasoner',
      effort: 'high',
      reasoningWireMode: 'deepseek_thinking',
      temperature: 0.8,
    });
    const deepseekOnBody = deepseekOn.requestBody(messages, [], 4096);
    assert.deepEqual(deepseekOnBody.thinking, { type: 'enabled' });
    assert.equal('temperature' in deepseekOnBody, false);

    const deepseekOff = createLlmTransport({
      provider: 'deepseek',
      protocol: 'chat-completions',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-reasoner',
      effort: 'off',
      reasoningWireMode: 'deepseek_thinking',
      temperature: 0.4,
    });
    const deepseekOffBody = deepseekOff.requestBody(messages, [], 4096);
    assert.deepEqual(deepseekOffBody.thinking, { type: 'disabled' });
    assert.equal(deepseekOffBody.temperature, 0.4);

    // Chat completions: qwen_thinking budgets
    const qwenBudgets: Array<['minimal' | 'low' | 'medium' | 'high' | 'max', number]> = [
      ['minimal', 1024],
      ['low', 2048],
      ['medium', 8192],
      ['high', 16384],
      ['max', 32768],
    ];
    for (const [effort, expectedBudget] of qwenBudgets) {
      const qwen = createLlmTransport({
        provider: 'qwen',
        protocol: 'chat-completions',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        model: 'qwen-plus',
        effort,
        reasoningWireMode: 'qwen_thinking',
      });
      const body = qwen.requestBody(messages, [], 4096);
      assert.equal(body.enable_thinking, true);
      assert.equal(body.thinking_budget, expectedBudget);
    }
    const qwenOff = createLlmTransport({
      provider: 'qwen',
      protocol: 'chat-completions',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-plus',
      effort: 'off',
      reasoningWireMode: 'qwen_thinking',
    });
    assert.equal(qwenOff.requestBody(messages, [], 4096).enable_thinking, false);

    // Chat completions: zhipu_thinking
    const zhipuOn = createLlmTransport({
      provider: 'zhipu',
      protocol: 'chat-completions',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      model: 'glm-4.5',
      effort: 'medium',
      reasoningWireMode: 'zhipu_thinking',
    });
    assert.deepEqual(zhipuOn.requestBody(messages, [], 4096).thinking, { type: 'enabled' });

    // Chat completions: ark_thinking
    const arkOn = createLlmTransport({
      provider: 'volcengine',
      protocol: 'chat-completions',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      model: 'doubao-seed-1-6-250615',
      effort: 'high',
      reasoningWireMode: 'ark_thinking',
    });
    const arkBody = arkOn.requestBody(messages, [], 4096);
    assert.deepEqual(arkBody.thinking, { type: 'enabled' });
    assert.equal(arkBody.reasoning_effort, 'high');

    // Anthropic messages: extended thinking ensures max_tokens > budget_tokens and omits temperature
    const anthropicOn = createLlmTransport({
      provider: 'anthropic',
      protocol: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-sonnet-4-20250514',
      effort: 'medium',
      reasoningWireMode: 'anthropic_thinking',
      temperature: 0.9,
    });
    const anthropicBody = anthropicOn.requestBody(messages, [], 4096);
    assert.deepEqual(anthropicBody.thinking, { type: 'enabled', budget_tokens: 8192 });
    assert.ok(typeof anthropicBody.max_tokens === 'number' && anthropicBody.max_tokens > 8192);
    assert.equal('temperature' in anthropicBody, false);

    const anthropicOff = createLlmTransport({
      provider: 'anthropic',
      protocol: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-sonnet-4-20250514',
      effort: 'off',
      reasoningWireMode: 'anthropic_thinking',
      temperature: 0.6,
    });
    const anthropicOffBody = anthropicOff.requestBody(messages, [], 4096);
    assert.equal('thinking' in anthropicOffBody, false);
    assert.equal(anthropicOffBody.temperature, 0.6);
  });

  test('extracts reasoning traces across chat, responses, anthropic, and <think> tags', () => {
    const chat = createLlmTransport({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'deepseek-r1',
    });
    assert.equal(
      chat.parseResponse({
        choices: [{ message: { content: 'Answer', reasoning: 'OpenRouter trace' } }],
      }).reasoningContent,
      'OpenRouter trace',
    );
    const thinkFallback = chat.parseResponse({
      choices: [{ message: { content: '<think>Step 1\nStep 2</think>\nFinal answer.' } }],
    });
    assert.equal(thinkFallback.content, 'Final answer.');
    assert.equal(thinkFallback.reasoningContent, 'Step 1\nStep 2');

    const responses = createLlmTransport({
      protocol: 'responses',
      baseUrl: 'https://llm.example/v1',
      model: 'o3',
    });
    const respParsed = responses.parseResponse({
      output: [
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Plan summary' }] },
        { type: 'message', content: [{ type: 'output_text', text: 'Done' }] },
      ],
    });
    assert.equal(respParsed.content, 'Done');
    assert.equal(respParsed.reasoningContent, 'Plan summary');

    const anthropic = createLlmTransport({
      protocol: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-sonnet-4-20250514',
    });
    const anthParsed = anthropic.parseResponse({
      content: [
        { type: 'thinking', thinking: 'Checking evidence...', signature: 'sig-1' },
        { type: 'text', text: 'Verified answer.' },
      ],
    });
    assert.equal(anthParsed.content, 'Verified answer.');
    assert.equal(anthParsed.reasoningContent, 'Checking evidence...');
    assert.equal(anthParsed.anthropicThinkingBlocks?.length, 1);
  });
});
