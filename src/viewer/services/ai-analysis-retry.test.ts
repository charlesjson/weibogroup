import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestDatabase } from '../../db/testing.js';
import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import type { AppConfig } from '../../config.js';
import type { ViewerContext } from '../context.js';
import { ConversationAnalysisRuntime } from '../../ai-analysis/ai-analysis-runtime.js';

const scenarios: {
  'provider-after-send': string;
  'provider-before-send': string;
  'send-acknowledgement': string;
  'send-acknowledgement-batch': string;
} = {
  'provider-after-send': 'does not send again after a successful write followed by a provider failure',
  'provider-before-send': 'does not automatically retry an explicit provider HTTP failure',
  'send-acknowledgement': 'stops the model tool loop after a send acknowledgement is lost',
  'send-acknowledgement-batch': 'stops remaining tool calls in the same response after an uncertain send',
};

for (const [scenario, title] of Object.entries(scenarios)) {
  test(title, async () => {
    const sendBeforeFailure: boolean = scenario !== 'provider-before-send';
    const uncertainSend: boolean = scenario.startsWith('send-acknowledgement');
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    const originalFetch: typeof fetch = globalThis.fetch;
    const llm: AppConfig['llm'] = {
      enabled: true,
      provider: 'custom',
      protocol: 'chat-completions',
      baseUrl: 'https://mock.invalid/v1',
      apiKey: 'mock-key',
      model: 'mock-model',
      maxMessages: 10,
      maxInputCharacters: 10000,
      maxOutputTokens: 1000,
      requestsPerWindow: 10,
      rateLimitWindowSeconds: 60,
      maxConcurrentRequests: 2,
      requestTimeoutMs: 60000,
      maxResponseBytes: 10000,
      maxQueuedJobsPerUser: 8,
    };
    const context = { db, config: { timezone: 'UTC', llm } } as ViewerContext;
    let sends: number = 0;
    let providerCalls: number = 0;
    const runtime: ConversationAnalysisRuntime = new ConversationAnalysisRuntime(context, {
      sendToolContext: context,
      sendMessage: async (_context, accountId, groupId) => {
        sends++;
        if (uncertainSend && sends === 1) throw new Error('simulated lost send acknowledgement');
        return { type: 'group-updated', accountId, groupId, newestMessageId: `sent-${sends}` };
      },
    });
    globalThis.fetch = async () => {
      providerCalls++;
      if (sendBeforeFailure && (providerCalls === 1 || (uncertainSend && providerCalls === 2))) {
        const sendCall: { id: string; type: string; function: { name: string; arguments: string } } = {
          id: `send-${providerCalls}`,
          type: 'function',
          function: {
            name: 'send_chat_message',
            arguments: JSON.stringify({ content: 'hello' }),
          },
        };
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls:
                    scenario === 'send-acknowledgement-batch'
                      ? [sendCall, { ...sendCall, id: `${sendCall.id}-second` }]
                      : [sendCall],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (uncertainSend) {
        return new Response(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'sent' } }] }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: 'simulated provider failure' }), { status: 500 });
    };
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'send-account',
        profileDir: '/tmp/send-account',
      });
      await db.groups.upsertGroup('send-account', 'send-group', 'Send group');
      const job: Awaited<ReturnType<typeof db.aiAnalysisJobs.create>> = await db.aiAnalysisJobs.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'send-account',
        groupId: 'send-group',
        kind: 'ask',
        question: '请发送 hello',
        fromDate: '2026-08-01',
        toDate: '2026-08-01',
        allowSend: true,
        messageCount: 0,
        sampledMessageCount: 0,
        truncated: false,
      });
      runtime.startJob(job);
      const deadline: number = Date.now() + 10000;
      while (runtime.isActive(job.id) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(runtime.isActive(job.id), false);
      const result: Awaited<ReturnType<typeof db.aiAnalysisJobs.getForOwner>> =
        await db.aiAnalysisJobs.getForOwner(job.id, BOOTSTRAP_OWNER_ID);
      assert.ok(result);
      assert.equal(sends, sendBeforeFailure ? 1 : 0);
      assert.equal(providerCalls, uncertainSend ? 1 : sendBeforeFailure ? 2 : 1);
      assert.equal(result.status, 'failed');
      assert.equal(result.runAttempts, 1);
      assert.equal(result.errorCode, sendBeforeFailure ? 'AI_WRITE_RESULT_UNCERTAIN' : 'LLM_PROVIDER_ERROR');
      await runtime.resumeJob(result, Math.floor(Date.now() / 1000) + 600);
      assert.equal(runtime.isActive(job.id), false);
      assert.equal(sends, sendBeforeFailure ? 1 : 0);
    } finally {
      await runtime.close();
      globalThis.fetch = originalFetch;
      await db.close();
    }
  });
}
