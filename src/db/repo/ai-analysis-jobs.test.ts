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
  test('lists owner-scoped AI jobs with kind/status filters and pagination', async () => {
    const db = await createTestDatabase({ poolMax: 4 });
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'ai-job-account',
        profileDir: '/tmp/ai-job-account',
      });
      await db.groups.upsertGroup('ai-job-account', 'ai-job-group', 'AI Jobs');

      const completed = await db.aiAnalysisJobs.createOrReuse(input('completed question'), 8);
      if (!('job' in completed)) throw new Error('completed job was unexpectedly limited');
      await db.aiAnalysisJobs.claim(completed.job.id);
      await db.aiAnalysisJobs.succeed(completed.job.id, {
        content: 'completed answer', model: 'test-model', messageCount: 10,
        sampledMessageCount: 10, usedMessageCount: 10, truncated: false, totalChunks: 2,
      });

      const queued = await db.aiAnalysisJobs.createOrReuse(input('queued question'), 8);
      if (!('job' in queued)) throw new Error('queued job was unexpectedly limited');

      const all = await db.aiAnalysisJobs.listForOwner(BOOTSTRAP_OWNER_ID, { limit: 10, offset: 0 });
      assert.equal(all.total, 2);
      assert.deepEqual(new Set(all.jobs.map((job) => job.question)), new Set(['queued question', 'completed question']));
      const completedRow = all.jobs.find((job) => job.question === 'completed question');
      assert.equal(completedRow?.content, 'completed answer');
      assert.equal(completedRow?.totalChunks, 2);

      const filtered = await db.aiAnalysisJobs.listForOwner(BOOTSTRAP_OWNER_ID, {
        kind: 'ask', status: 'succeeded', limit: 1, offset: 0,
      });
      assert.equal(filtered.total, 1);
      assert.equal(filtered.jobs[0]?.id, completed.job.id);

      const page = await db.aiAnalysisJobs.listForOwner(BOOTSTRAP_OWNER_ID, { limit: 1, offset: 1 });
      assert.equal(page.total, 2);
      assert.equal(page.jobs.length, 1);
      assert.equal(page.jobs[0]?.id, all.jobs[1]?.id);

      const other = await db.aiAnalysisJobs.listForOwner('other-owner', { limit: 10, offset: 0 });
      assert.equal(other.total, 0);
      assert.equal(other.jobs.length, 0);
    } finally {
      await db.close();
    }
  });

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
