import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { AppConfig } from '../../config.js';
import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import { createTestDatabase } from '../../db/testing.js';
import type { ViewerContext } from '../context.js';
import { submitAiAnalysisJob, type AiSubmissionLlmConfig } from './ai-analysis-submission.js';

describe('AI analysis submission module', () => {
  test('admits and deduplicates without sampling the full conversation', async () => {
    const db = await createTestDatabase();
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

      let sampled = false;
      const originalSample = db.messages.sampleMessagesAcrossRange.bind(db.messages);
      db.messages.sampleMessagesAcrossRange = async (...args) => {
        sampled = true;
        return originalSample(...args);
      };
      let rateLimitCalls = 0;
      let started = 0;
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
      const llmConfig: AiSubmissionLlmConfig = {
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
      const body = {
        accountId: 'submission-account',
        groupId: 'submission-group',
        from: '1970-01-01',
        to: '1970-01-01',
      };
      const first = await submitAiAnalysisJob({
        body,
        ownerUserId: BOOTSTRAP_OWNER_ID,
        kind: 'summary',
        timeZone: 'Asia/Shanghai',
        context,
        llmConfig,
        startJob: () => { started += 1; },
      });
      assert.equal(first.ok, true);
      if (!first.ok) throw new Error('first submission was rejected');
      assert.equal(first.job.messageCount, 1);
      assert.equal(first.job.sampledMessageCount, 1);
      assert.equal(first.job.timeZone, 'Asia/Shanghai');
      assert.equal(sampled, false);

      const duplicate = await submitAiAnalysisJob({
        body,
        ownerUserId: BOOTSTRAP_OWNER_ID,
        kind: 'summary',
        timeZone: 'Asia/Shanghai',
        context,
        llmConfig,
        startJob: () => { started += 1; },
      });
      assert.equal(duplicate.ok, true);
      if (!duplicate.ok) throw new Error('duplicate submission was rejected');
      assert.equal(duplicate.reused, true);
      assert.equal(duplicate.job.id, first.job.id);
      assert.equal(rateLimitCalls, 1);
      assert.equal(started, 2);
    } finally {
      await db.close();
    }
  });
});
