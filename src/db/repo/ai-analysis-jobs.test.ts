import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BOOTSTRAP_OWNER_ID } from '../ownership.js';
import { createTestDatabase } from '../testing.js';
import type { CreateAiAnalysisJobInput } from './ai-analysis-jobs.js';

function input(question: string): CreateAiAnalysisJobInput {
  return {
    ownerUserId: BOOTSTRAP_OWNER_ID,
    accountId: 'ai-job-account',
    groupId: 'ai-job-group',
    fromDate: '2026-08-01',
    toDate: '2026-08-01',
    kind: 'ask',
    question,
    messageCount: 10,
    sampledMessageCount: 10,
    truncated: false,
  };
}

describe('AiAnalysisJobsRepo admission', () => {
  test('deduplicates identical active requests and enforces the owner queue budget', async () => {
    const db = await createTestDatabase({ poolMax: 4 });
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'ai-job-account',
        profileDir: '/tmp/ai-job-account',
      });
      await db.groups.upsertGroup('ai-job-account', 'ai-job-group', 'AI Jobs');

      const first = await db.aiAnalysisJobs.createOrReuse(input('first question'), 2);
      assert.equal('job' in first && first.reused, false);
      if (!('job' in first)) throw new Error('first job was unexpectedly limited');
      assert.equal(await db.aiAnalysisJobs.hasAvailableSlot(BOOTSTRAP_OWNER_ID, 2), true);

      const duplicate = await db.aiAnalysisJobs.createOrReuse(input('first question'), 2);
      assert.equal('job' in duplicate && duplicate.reused, true);
      if (!('job' in duplicate)) throw new Error('duplicate job was unexpectedly limited');
      assert.equal(duplicate.job.id, first.job.id);

      const second = await db.aiAnalysisJobs.createOrReuse(input('second question'), 2);
      assert.equal('job' in second && second.reused, false);
      assert.equal('limited' in second, false);
      assert.equal(await db.aiAnalysisJobs.hasAvailableSlot(BOOTSTRAP_OWNER_ID, 2), false);

      const limited = await db.aiAnalysisJobs.createOrReuse(input('third question'), 2);
      assert.deepEqual(limited, { limited: true });
    } finally {
      await db.close();
    }
  });

  test('serializes concurrent admissions for one owner', async () => {
    const db = await createTestDatabase({ poolMax: 4 });
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'ai-job-account',
        profileDir: '/tmp/ai-job-account',
      });
      await db.groups.upsertGroup('ai-job-account', 'ai-job-group', 'AI Jobs');

      const results = await Promise.all([
        db.aiAnalysisJobs.createOrReuse(input('parallel one'), 1),
        db.aiAnalysisJobs.createOrReuse(input('parallel two'), 1),
      ]);
      assert.equal(results.filter((result) => 'job' in result).length, 1);
      assert.equal(results.filter((result) => 'limited' in result).length, 1);
    } finally {
      await db.close();
    }
  });

  test('only requeues running jobs after a durable stale threshold', async () => {
    const db = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'ai-job-account',
        profileDir: '/tmp/ai-job-account',
      });
      await db.groups.upsertGroup('ai-job-account', 'ai-job-group', 'AI Jobs');
      const created = await db.aiAnalysisJobs.createOrReuse(input('stale question'), 2);
      if (!('job' in created)) throw new Error('stale job was unexpectedly limited');
      const running = await db.aiAnalysisJobs.claim(created.job.id);
      assert.ok(running);
      assert.equal(await db.aiAnalysisJobs.requeueStale(
        created.job.id,
        BOOTSTRAP_OWNER_ID,
        (running?.updatedAt ?? 0) - 1,
      ), undefined);
      const requeued = await db.aiAnalysisJobs.requeueStale(
        created.job.id,
        BOOTSTRAP_OWNER_ID,
        (running?.updatedAt ?? 0) + 1,
      );
      assert.equal(requeued?.status, 'queued');
    } finally {
      await db.close();
    }
  });
});
