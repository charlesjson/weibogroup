import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  createLlmTransport,
  extractThinkTagReasoning,
  InlineReasoningTagSplitter,
} from './chat-transport.js';
import {
  LlmProviderError,
  OpenAiChatClient,
  type LlmStreamDelta,
  type LlmToolDefinition,
} from './chat-client.js';
import { ConversationAiService, type ConversationAiStreamUpdate } from './conversation.js';

function sseResponse(frames: readonly string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

const searchTool: LlmToolDefinition = {
  type: 'function',
  function: {
    name: 'search_chat_messages',
    description: 'Search messages',
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
  },
};

describe('Multi-format reasoning parsers & Responses wire parity', () => {
  test('guards Responses reasoning with wireMode !== none and sets summary:auto except DeepSeek', () => {
    const openAi = createLlmTransport({
      provider: 'openai',
      protocol: 'responses',
      baseUrl: 'https://api.openai.com/v1',
      model: 'o3',
      effort: 'medium',
      reasoningWireMode: 'openai_effort',
    });
    assert.deepEqual(openAi.requestBody([{ role: 'user', content: 'hi' }], [], 1024).reasoning, {
      effort: 'medium',
      summary: 'auto',
    });

    const deepSeek = createLlmTransport({
      provider: 'deepseek',
      protocol: 'responses',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-v4-pro',
      effort: 'high',
      reasoningWireMode: 'openai_effort',
    });
    assert.deepEqual(deepSeek.requestBody([{ role: 'user', content: 'hi' }], [], 1024).reasoning, {
      effort: 'high',
    });

    const wireNone = createLlmTransport({
      provider: 'openai',
      protocol: 'responses',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4.1',
      effort: 'high',
      reasoningWireMode: 'none',
      temperature: 0.3,
    });
    const wireNoneBody = wireNone.requestBody([{ role: 'user', content: 'hi' }], [], 1024);
    assert.equal('reasoning' in wireNoneBody, false);
    assert.equal(wireNoneBody.temperature, 0.3);
  });

  test('chat-completions parses reasoning_details (skipping encrypted), thought, thinking, and array content parts', () => {
    const chat = createLlmTransport({
      protocol: 'chat-completions',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'openrouter/auto',
    });

    const withDetails = chat.parseResponse({
      choices: [
        {
          message: {
            content: 'Answer A',
            reasoning_details: [
              { type: 'reasoning.encrypted', data: 'ciphertext-should-be-skipped' },
              { type: 'reasoning.summary', summary: 'Summary part' },
              { type: 'reasoning.text', text: 'Detail part' },
            ],
          },
        },
      ],
    });
    assert.equal(withDetails.content, 'Answer A');
    assert.equal(withDetails.reasoningContent, 'Summary part\n\nDetail part');

    const withThought = chat.parseResponse({
      choices: [{ message: { content: 'Answer B', thought: 'Gemini thought' } }],
    });
    assert.equal(withThought.reasoningContent, 'Gemini thought');

    const withThinking = chat.parseResponse({
      choices: [{ message: { content: 'Answer C', thinking: 'Custom thinking' } }],
    });
    assert.equal(withThinking.reasoningContent, 'Custom thinking');

    const withArrayParts = chat.parseResponse({
      choices: [
        {
          message: {
            content: [
              { type: 'text', thought: true, text: 'Part thought 1' },
              { type: 'reasoning', text: 'Part thought 2' },
              { type: 'text', text: 'Visible ' },
              { type: 'text', text: 'Answer' },
            ],
          },
        },
      ],
    });
    assert.equal(withArrayParts.content, 'Visible Answer');
    assert.equal(withArrayParts.reasoningContent, 'Part thought 1\n\nPart thought 2');
  });

  test('responses parser deduplicates summary vs content, filters message reasoning, and reads top-level reasoning', () => {
    const responses = createLlmTransport({
      protocol: 'responses',
      baseUrl: 'https://api.openai.com/v1',
      model: 'o3',
    });

    // Prefers summary over content when both exist on the same reasoning item
    const deduped = responses.parseResponse({
      output: [
        {
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'Preferred summary' }],
          content: [{ type: 'reasoning_text', text: 'Duplicate content' }],
        },
        {
          type: 'message',
          content: [
            { type: 'thought', text: 'Filtered out of answer' },
            { type: 'output_text', text: 'Clean answer' },
          ],
        },
      ],
    });
    assert.equal(deduped.content, 'Clean answer');
    assert.equal(deduped.reasoningContent, 'Preferred summary\n\nFiltered out of answer');

    // Falls back to content/reasoning block fields when summary is empty
    const fallbackContent = responses.parseResponse({
      output: [
        {
          type: 'reasoning',
          summary: [],
          content: [{ type: 'reasoning_text', reasoning: 'Fallback reasoning field' }],
        },
        { type: 'message', content: [{ type: 'output_text', text: 'OK' }] },
      ],
    });
    assert.equal(fallbackContent.reasoningContent, 'Fallback reasoning field');

    // Top-level body.reasoning fallback
    const topLevel = responses.parseResponse({
      reasoning: { summary: 'Top-level reasoning summary' },
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Top answer' }] }],
    });
    assert.equal(topLevel.content, 'Top answer');
    assert.equal(topLevel.reasoningContent, 'Top-level reasoning summary');
  });

  test('anthropic parser falls back to item.text on thinking blocks and preserves redacted_thinking for replay', () => {
    const anthropic = createLlmTransport({
      protocol: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-sonnet-4-20250514',
    });
    const parsed = anthropic.parseResponse({
      content: [
        { type: 'thinking', text: 'Fallback text thinking', signature: 'sig-1' },
        { type: 'redacted_thinking', data: 'opaque-redacted-payload' },
        { type: 'text', text: 'Anthropic answer' },
      ],
    });
    assert.equal(parsed.content, 'Anthropic answer');
    assert.equal(parsed.reasoningContent, 'Fallback text thinking');
    assert.deepEqual(parsed.anthropicThinkingBlocks, [
      { type: 'thinking', text: 'Fallback text thinking', signature: 'sig-1' },
      { type: 'redacted_thinking', data: 'opaque-redacted-payload' },
    ]);
  });

  test('extracts <think>/<thought>/<thinking>/<reasoning> case-insensitively and strips tags even when reasoning field is present', () => {
    for (const tag of ['think', 'THOUGHT', 'Thinking', 'REASONING']) {
      const out = extractThinkTagReasoning(`<${tag}>Secret plan</${tag}>\nFinal answer`);
      assert.equal(out.reasoningContent, 'Secret plan');
      assert.equal(out.content, 'Final answer');
    }

    // Strips inline tag from content even when separate reasoning_content was already returned
    const chat = createLlmTransport({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'r1',
    });
    const both = chat.parseResponse({
      choices: [
        {
          message: {
            reasoning_content: 'Structured trace',
            content: '<thought>Inline trace</thought>\nClean final text',
          },
        },
      ],
    });
    assert.equal(both.content, 'Clean final text');
    assert.equal(both.reasoningContent, 'Structured trace\n\nInline trace');
  });

  test('InlineReasoningTagSplitter separates tags split across arbitrary single-character chunks', () => {
    const splitter = new InlineReasoningTagSplitter();
    const input = '<THOUGHT>a < b & c</THOUGHT>\nHello <thinking>second</thinking> world';
    let reasoning = '';
    let content = '';
    for (const ch of input) {
      const delta = splitter.push(ch);
      reasoning += delta.reasoningDelta;
      content += delta.contentDelta;
    }
    const flushed = splitter.flush();
    reasoning += flushed.reasoningDelta;
    content += flushed.contentDelta;

    assert.equal(reasoning, 'a < b & c\n\nsecond');
    assert.equal(content, 'Hello  world');
  });
});

describe('SSE streaming across all 3 protocols and fallbacks', () => {
  test('chat-completions SSE streams reasoning, split inline tags, tool calls, and thinking duration', async () => {
    const deltas: LlmStreamDelta[] = [];
    let callCount = 0;
    const client = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'deepseek-r1',
      maxOutputTokens: 2048,
      fetch: async (_url, init) => {
        callCount += 1;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        assert.equal(body.stream, true);
        if (callCount === 1) {
          return sseResponse([
            `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Checking ' } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: { reasoning_details: [{ type: 'reasoning.encrypted', data: 'skip' }, { type: 'reasoning.text', text: 'archive...' }] } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'search_chat_messages', arguments: '{"qu' } }] } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ery":"tea"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`,
            'data: [DONE]\n\n',
          ]);
        }
        return sseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: '<tho' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'ught>Verified' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: '</thought>\nFinal ' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'answer!' }, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ]);
      },
    });

    const toolCallsObserved: string[][] = [];
    const result = await client.completeWithToolsDetailed(
      [{ role: 'user', content: 'Find tea' }],
      [searchTool],
      async (tc) => {
        assert.equal(tc.function.arguments, '{"query":"tea"}');
        return JSON.stringify({ messages: [{ messageId: 'm1', content: 'green tea' }] });
      },
      1024,
      {
        onDelta: (d) => deltas.push(d),
        onToolCalls: (names) => toolCallsObserved.push([...names]),
      },
    );

    assert.equal(result.content, 'Final answer!');
    assert.equal(
      result.reasoningContent,
      '### 检索核验 · search_chat_messages\n\nChecking archive...\n\n### 综合推理\n\nVerified',
    );
    assert.equal(typeof result.thinkingDurationMs, 'number');
    assert.ok((result.thinkingDurationMs ?? -1) >= 0);
    assert.deepEqual(toolCallsObserved, [['search_chat_messages']]);
    assert.equal(
      deltas.map((d) => d.contentDelta ?? '').join(''),
      'Final answer!',
    );
  });

  test('responses SSE streams reasoning summary, output text, function calls, and reconciles completed without duplication', async () => {
    let callCount = 0;
    const requests: Array<Record<string, unknown>> = [];
    const client = new OpenAiChatClient({
      provider: 'openai',
      protocol: 'responses',
      baseUrl: 'https://api.openai.com/v1',
      model: 'o3',
      effort: 'high',
      maxOutputTokens: 2048,
      fetch: async (_url, init) => {
        callCount += 1;
        requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (callCount === 1) {
          return sseResponse([
            `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: 'response.reasoning_summary_text.delta', delta: 'Plan step 1' })}\n\n`,
            `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_r1', name: 'search_chat_messages', arguments: '' } })}\n\n`,
            `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"query":"plan"}' })}\n\n`,
            `event: response.completed\ndata: ${JSON.stringify({
              type: 'response.completed',
              response: {
                status: 'completed',
                output: [
                  { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Plan step 1' }] },
                  { type: 'function_call', id: 'fc_1', call_id: 'call_r1', name: 'search_chat_messages', arguments: '{"query":"plan"}' },
                ],
              },
            })}\n\n`,
          ]);
        }
        return sseResponse([
          `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: 'response.reasoning_summary_text.delta', delta: 'Synth' })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Done!' })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: {
              status: 'completed',
              output: [
                { type: 'reasoning', id: 'rs_2', summary: [{ type: 'summary_text', text: 'Synth' }] },
                { type: 'message', content: [{ type: 'output_text', text: 'Done!' }] },
              ],
            },
          })}\n\n`,
        ]);
      },
    });

    const deltas: LlmStreamDelta[] = [];
    const result = await client.completeWithToolsDetailed(
      [{ role: 'user', content: 'Check plan' }],
      [searchTool],
      async () => '{"messages":[]}',
      1024,
      (d) => deltas.push(d),
    );

    assert.equal(result.content, 'Done!');
    assert.equal(
      result.reasoningContent,
      '### 检索核验 · search_chat_messages\n\nPlan step 1\n\n### 综合推理\n\nSynth',
    );
    // Verify completed event did NOT duplicate streamed text
    assert.equal(deltas.map((d) => d.contentDelta ?? '').join(''), 'Done!');
    assert.equal(deltas.map((d) => d.reasoningDelta ?? '').join(''), 'Plan step 1Synth');
    // Verify responsesOutput (including reasoning item) was replayed on turn 2
    const secondInput = requests[1]?.input as Array<Record<string, unknown>>;
    assert.ok(secondInput.some((item) => item.type === 'reasoning' && item.id === 'rs_1'));
  });

  test('anthropic-messages SSE streams thinking + redacted_thinking + tool_use and replays both thinking blocks', async () => {
    let callCount = 0;
    const requests: Array<Record<string, unknown>> = [];
    const client = new OpenAiChatClient({
      provider: 'anthropic',
      protocol: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'ant-key',
      model: 'claude-sonnet-4-20250514',
      effort: 'low',
      reasoningWireMode: 'anthropic_thinking',
      maxOutputTokens: 4096,
      fetch: async (_url, init) => {
        callCount += 1;
        requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (callCount === 1) {
          return sseResponse([
            `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Deep check' } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-abc' } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'redacted-xyz' } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'search_chat_messages', input: {} } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"query":"abc"}' } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 2 })}\n\n`,
          ]);
        }
        return sseResponse([
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Anthropic SSE answer' } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
        ]);
      },
    });

    const result = await client.completeWithToolsDetailed(
      [{ role: 'user', content: 'Check' }],
      [searchTool],
      async () => '{"messages":[]}',
      4096,
      () => undefined,
    );

    assert.equal(result.content, 'Anthropic SSE answer');
    assert.equal(result.reasoningContent, '### 检索核验 · search_chat_messages\n\nDeep check');
    const secondMessages = requests[1]?.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    const assistantMsg = secondMessages.find((m) => m.role === 'assistant');
    assert.deepEqual(assistantMsg?.content.slice(0, 2), [
      { type: 'thinking', thinking: 'Deep check', signature: 'sig-abc' },
      { type: 'redacted_thinking', data: 'redacted-xyz' },
    ]);
  });

  test('falls back to JSON parsing when content-type is not text/event-stream and retries 400 on stream/summary', async () => {
    // 1. Non-SSE JSON response even though stream: true was sent
    const deltas: LlmStreamDelta[] = [];
    const jsonFallbackClient = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'm1',
      maxOutputTokens: 1024,
      stream: true,
      fetch: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'JSON fallback', reasoning_content: 'JSON thought' } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    const fallbackResult = await jsonFallbackClient.completeDetailed(
      [{ role: 'user', content: 'hi' }],
      1024,
      (d) => deltas.push(d),
    );
    assert.equal(fallbackResult.content, 'JSON fallback');
    assert.equal(fallbackResult.reasoningContent, 'JSON thought');
    assert.equal(deltas.length, 2);

    // 2. Upstream returns 400 rejecting summary AND stream -> retries cleanly without them
    const seenBodies: Array<Record<string, unknown>> = [];
    const retryClient = new OpenAiChatClient({
      provider: 'openai',
      protocol: 'responses',
      baseUrl: 'https://llm.example/v1',
      model: 'o3',
      effort: 'high',
      maxOutputTokens: 1024,
      stream: true,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        seenBodies.push(body);
        if (body.stream === true) {
          return new Response('stream is not supported', { status: 400 });
        }
        const reasoning = body.reasoning as Record<string, unknown> | undefined;
        if (reasoning && 'summary' in reasoning) {
          return new Response('reasoning.summary is not supported', { status: 400 });
        }
        return new Response(
          JSON.stringify({
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'Recovered!' }] }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const recovered = await retryClient.completeDetailed([{ role: 'user', content: 'hi' }]);
    assert.equal(recovered.content, 'Recovered!');
    assert.equal(seenBodies.length, 3);
    assert.equal(seenBodies[0]?.stream, true);
    assert.equal(seenBodies[1]?.stream, undefined);
    assert.deepEqual(seenBodies[2]?.reasoning, { effort: 'high' });
  });

  test('enforces maxResponseBytes on SSE streams', async () => {
    const client = new OpenAiChatClient({
      protocol: 'chat-completions',
      baseUrl: 'https://llm.example/v1',
      model: 'm1',
      maxOutputTokens: 1024,
      maxResponseBytes: 64,
      stream: true,
      fetch: async () =>
        sseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'x'.repeat(200) } }] })}\n\n`,
        ]),
    });
    await assert.rejects(
      () => client.completeDetailed([{ role: 'user', content: 'hi' }]),
      (err: unknown) =>
        err instanceof LlmProviderError && err.code === 'LLM_PROVIDER_RESPONSE_TOO_LARGE',
    );
  });
});

describe('ConversationAiService multi-step reasoning & stream isolation', () => {
  test('formats multi-chunk reasoning with ### 分段 headers and never leaks chunk digests into content', async () => {
    const updates: ConversationAiStreamUpdate[] = [];
    let callIdx = 0;
    const service = new ConversationAiService(
      {
        complete: async () => 'unused',
        completeDetailed: async (_messages, _maxTokens, hooks) => {
          callIdx += 1;
          if (callIdx === 1) {
            hooks?.onReasoningSnapshot?.('Chunk 1 thought', 120);
            hooks?.onDelta?.({ contentDelta: 'INTERMEDIATE_CHUNK_1_DIGEST' });
            return {
              content: 'INTERMEDIATE_CHUNK_1_DIGEST',
              reasoningContent: 'Chunk 1 thought',
              thinkingDurationMs: 120,
            };
          }
          if (callIdx === 2) {
            hooks?.onReasoningSnapshot?.('Chunk 2 thought', 180);
            hooks?.onDelta?.({ contentDelta: 'INTERMEDIATE_CHUNK_2_DIGEST' });
            return {
              content: 'INTERMEDIATE_CHUNK_2_DIGEST',
              reasoningContent: 'Chunk 2 thought',
              thinkingDurationMs: 180,
            };
          }
          hooks?.onReasoningSnapshot?.('Final synth thought', 250);
          hooks?.onDelta?.({ contentDelta: 'FINAL_VISIBLE_SUMMARY' });
          return {
            content: 'FINAL_VISIBLE_SUMMARY',
            reasoningContent: 'Final synth thought',
            thinkingDurationMs: 250,
          };
        },
      },
      {
        model: 'test-model',
        maxInputCharacters: 500,
        maxChunkCharacters: 180,
        onStream: (u) => updates.push(u),
      },
    );

    const result = await service.summarize({
      groupName: 'TestGroup',
      fromDate: '2026-08-01',
      toDate: '2026-08-01',
      timezone: 'Asia/Shanghai',
      openGapCount: 0,
      totalMessageCount: 2,
      sampling: 'complete',
      messages: [
        {
          messageId: 'm-1',
          messageTime: 1_754_000_000,
          messageKind: 'text',
          senderUid: 'u1',
          senderName: 'Alice',
          content: 'First substantial discussion about architecture decisions and benchmarks',
        },
        {
          messageId: 'm-2',
          messageTime: 1_754_000_100,
          messageKind: 'text',
          senderUid: 'u2',
          senderName: 'Bob',
          content: 'Second substantial discussion about deployment schedules and rollback plan',
        },
      ],
    });

    assert.equal(
      result.reasoningContent,
      '### 分段 1/2\n\nChunk 1 thought\n\n### 分段 2/2\n\nChunk 2 thought\n\n### 综合推理\n\nFinal synth thought',
    );
    assert.equal(result.thinkingDurationMs, 550);
    // Ensure intermediate chunk digests NEVER appeared in any streamed content update
    for (const update of updates) {
      assert.ok(
        !update.content?.includes('INTERMEDIATE_CHUNK'),
        `Chunk digest leaked into streamed content: ${update.content}`,
      );
    }
    assert.ok(updates.some((u) => u.stage === 'mapping'));
    assert.ok(updates.some((u) => u.stage === 'answering' && u.content === 'FINAL_VISIBLE_SUMMARY'));
  });

  test('keeps single-turn reasoning clean without redundant headers', async () => {
    const service = new ConversationAiService(
      {
        complete: async () => 'unused',
        completeDetailed: async () => ({
          content: 'Direct answer',
          reasoningContent: 'Simple single-turn trace',
          thinkingDurationMs: 420,
        }),
      },
      { model: 'test-model', maxInputCharacters: 50_000 },
    );
    const result = await service.ask(
      {
        groupName: 'TestGroup',
        fromDate: '2026-08-01',
        toDate: '2026-08-01',
        timezone: 'Asia/Shanghai',
        openGapCount: 0,
        totalMessageCount: 1,
        sampling: 'complete',
        messages: [
          {
            messageId: 'm-1',
            messageTime: 1_754_000_000,
            messageKind: 'text',
            senderUid: 'u1',
            senderName: 'Alice',
            content: 'We ship on Friday',
          },
        ],
      },
      'When do we ship?',
    );
    assert.equal(result.reasoningContent, 'Simple single-turn trace');
    assert.equal(result.thinkingDurationMs, 420);
    assert.equal(result.reasoningContent?.includes('###'), false);
  });
});
