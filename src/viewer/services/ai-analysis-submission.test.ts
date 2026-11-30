import type { ResolvedLlmConfig } from '../../ai-analysis/llm-settings.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { AppConfig } from '../../config.js';
import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import { createTestDatabase } from '../../db/testing.js';
import type { ViewerContext } from '../context.js';
import { submitAiAnalysisJob } from '../../ai-analysis/ai-analysis-submission.js';
import type { ExportMessageRow, SampleMessagesOptions } from '../../db/repo/messages.js';

describe('AI analysis submission module', () => {
  test('admits and deduplicates without sampling the full conversation', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'submission-account',
        profileDir: '/tmp/submission-account',
      });
      await db.groups.upsertGroup('submission-account', 'submission-group', 'Submission Group');
      await db.messages.upsertMessage({
        accountId: 'submission-account',
        groupId: 'submission-group',
        messageId: 'submission-message',
        messageTime: 1_000,
        content: 'one message',
        rawJson: {},
      });

      let sampled: boolean = false;
      const originalSample: (
        opts: SampleMessagesOptions,
        totalMessageCount: number,
      ) => Promise<ExportMessageRow[]> = db.messages.sampleMessagesAcrossRange.bind(db.messages);
      db.messages.sampleMessagesAcrossRange = async (...args) => {
        sampled = true;
        return originalSample(...args);
      };
      let rateLimitCalls: number = 0;
      let started: number = 0;
      const context: ViewerContext = {
        db,
        config: { timezone: 'Asia/Shanghai', llm: { maxMessages: 2 } },
        authRateLimiter: {
          consume: async () => {
            rateLimitCalls += 1;
            return { allowed: true, retryAfterSeconds: 0 };
          },
        },
      } as unknown as ViewerContext;
      const llmConfig: ResolvedLlmConfig = {
        ...(context.config.llm as AppConfig['llm']),
        enabled: true,
        configured: true,
        provider: 'custom',
        baseUrl: 'https://llm.example/v1',
        model: 'test-model',
        apiKey: 'secret',
        maxMessages: 2,
        maxInputCharacters: 120_000,
        maxOutputTokens: 3_000,
        requestsPerWindow: 10,
        rateLimitWindowSeconds: 60,
        maxConcurrentRequests: 2,
        requestTimeoutMs: 60_000,
        maxResponseBytes: 2_097_152,
        maxQueuedJobsPerUser: 2,
      };
      const body: { accountId: string; groupId: string; from: string; to: string } = {
        accountId: 'submission-account',
        groupId: 'submission-group',
        from: '1970-01-01',
        to: '1970-01-01',
      };
      const first: Awaited<ReturnType<typeof submitAiAnalysisJob>> = await submitAiAnalysisJob({
        body,
        ownerUserId: BOOTSTRAP_OWNER_ID,
        kind: 'summary',
        timeZone: 'Asia/Shanghai',
        context,
        llmConfig,
        startJob: () => {
          started += 1;
        },
      });
      assert.equal(first.ok, true);
      if (!first.ok) throw new Error('first submission was rejected');
      assert.equal(first.job.messageCount, 1);
      assert.equal(first.job.sampledMessageCount, 1);
      assert.equal(first.job.timeZone, 'Asia/Shanghai');
      assert.equal(sampled, false);

      const duplicate: Awaited<ReturnType<typeof submitAiAnalysisJob>> = await submitAiAnalysisJob({
        body,
        ownerUserId: BOOTSTRAP_OWNER_ID,
        kind: 'summary',
        timeZone: 'Asia/Shanghai',
        context,
        llmConfig,
        startJob: () => {
          started += 1;
        },
      });
      assert.equal(duplicate.ok, true);
      if (!duplicate.ok) throw new Error('duplicate submission was rejected');
      assert.equal(duplicate.reused, true);
      assert.equal(duplicate.job.id, first.job.id);
      assert.equal(rateLimitCalls, 1);
      assert.equal(started, 2);

      for (let index: number = 2; index <= 3; index += 1) {
        await db.messages.upsertMessage({
          accountId: 'submission-account',
          groupId: 'submission-group',
          messageId: `submission-message-${index}`,
          messageTime: 1_000 + index,
          content: `message ${index}`,
          rawJson: {},
        });
      }
      const historical: Awaited<ReturnType<typeof submitAiAnalysisJob>> = await submitAiAnalysisJob({
        body: {
          accountId: 'submission-account',
          groupId: 'submission-group',
          from: '1970-01-02',
          to: '1970-01-02',
          question: '总结昨天全部发言',
        },
        ownerUserId: BOOTSTRAP_OWNER_ID,
        kind: 'ask',
        question: '总结昨天全部发言',
        context,
        llmConfig,
        startJob: () => {
          started += 1;
        },
      });
      assert.equal(historical.ok, true);
      if (!historical.ok) throw new Error('historical submission was rejected');
      assert.equal(historical.job.messageCount, 3);
      assert.equal(historical.job.sampledMessageCount, 3);
      assert.equal(historical.job.truncated, false);
    } finally {
      await db.close();
    }
  });
});
