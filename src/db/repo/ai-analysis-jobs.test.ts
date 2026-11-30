import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BOOTSTRAP_OWNER_ID } from '../ownership.js';
import { createTestDatabase } from '../testing.js';
import type {
  CreateAiAnalysisJobInput,
  AiAnalysisJob,
  CreateAiAnalysisJobResult,
} from './ai-analysis-jobs.js';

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
  test('never automatically replays a job after a claim-fenced write has started', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'ai-job-account',
        profileDir: '/tmp/ai-job-account',
      });
      await db.groups.upsertGroup('ai-job-account', 'ai-job-group', 'AI Jobs');
      const created: Awaited<ReturnType<typeof db.aiAnalysisJobs.create>> = await db.aiAnalysisJobs.create(
        input('send once'),
      );
      const running: Awaited<ReturnType<typeof db.aiAnalysisJobs.claim>> = await db.aiAnalysisJobs.claim(
        created.id,
      );
      assert.ok(running?.claimToken);
      assert.equal(await db.aiAnalysisJobs.markWriteStarted(created.id, 'obsolete-claim'), false);
      assert.equal(await db.aiAnalysisJobs.markWriteStarted(created.id, running.claimToken), true);
      assert.equal(
        await db.aiAnalysisJobs.requeueInterrupted(created.id, BOOTSTRAP_OWNER_ID, running.claimToken),
        undefined,
      );
      assert.equal(
        await db.aiAnalysisJobs.requeueStale(created.id, BOOTSTRAP_OWNER_ID, running.updatedAt + 10),
        undefined,
      );
      const recovered: Awaited<ReturnType<typeof db.aiAnalysisJobs.getForOwner>> =
        await db.aiAnalysisJobs.getForOwner(created.id, BOOTSTRAP_OWNER_ID);
      assert.equal(recovered?.status, 'failed');
      assert.equal(recovered?.errorCode, 'AI_WRITE_RESULT_UNCERTAIN');
      assert.equal(await db.aiAnalysisJobs.claim(created.id), undefined);
      assert.equal(await db.aiAnalysisJobs.markWriteStarted(created.id, running.claimToken), false);
    } finally {
      await db.close();
    }
  });

  test('bulk recovery fails uncertain sends while safely requeuing read-only work', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'ai-job-account',
        profileDir: '/tmp/ai-job-account',
      });
      await db.groups.upsertGroup('ai-job-account', 'ai-job-group', 'AI Jobs');
      const write: Awaited<ReturnType<typeof db.aiAnalysisJobs.create>> = await db.aiAnalysisJobs.create(
        input('write'),
      );
      const read: Awaited<ReturnType<typeof db.aiAnalysisJobs.create>> = await db.aiAnalysisJobs.create({
        ...input('read'),
        allowSend: false,
      });
      const writing: Awaited<ReturnType<typeof db.aiAnalysisJobs.claim>> = await db.aiAnalysisJobs.claim(
        write.id,
      );
      const reading: Awaited<ReturnType<typeof db.aiAnalysisJobs.claim>> = await db.aiAnalysisJobs.claim(
        read.id,
      );
      assert.ok(writing?.claimToken && reading?.claimToken);
      assert.equal(await db.aiAnalysisJobs.markWriteStarted(read.id, reading.claimToken), false);
      assert.equal(await db.aiAnalysisJobs.markWriteStarted(write.id, writing.claimToken), true);
      const requeued: number = await db.aiAnalysisJobs.requeueStaleJobs(
        Math.floor(Date.now() / 1000) + 10,
        10,
      );
      assert.equal(requeued, 1);
      assert.equal(
        (await db.aiAnalysisJobs.getForOwner(write.id, BOOTSTRAP_OWNER_ID))?.errorCode,
        'AI_WRITE_RESULT_UNCERTAIN',
      );
      assert.equal((await db.aiAnalysisJobs.getForOwner(read.id, BOOTSTRAP_OWNER_ID))?.status, 'queued');
    } finally {
      await db.close();
    }
  });

  test('lists owner-scoped AI jobs with kind/status filters and pagination', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase({ poolMax: 4 });
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'ai-job-account',
        profileDir: '/tmp/ai-job-account',
      });
      await db.groups.upsertGroup('ai-job-account', 'ai-job-group', 'AI Jobs');

      const completed: Awaited<ReturnType<typeof db.aiAnalysisJobs.createOrReuse>> =
        await db.aiAnalysisJobs.createOrReuse(input('completed question'), 8);
      if (!('job' in completed)) throw new Error('completed job was unexpectedly limited');
      const claimedCompleted: Awaited<ReturnType<typeof db.aiAnalysisJobs.claim>> =
        await db.aiAnalysisJobs.claim(completed.job.id);
      assert.ok(claimedCompleted?.claimToken);
      await db.aiAnalysisJobs.succeed(completed.job.id, claimedCompleted.claimToken!, {
        content: 'completed answer',
        model: 'test-model',
        messageCount: 10,
        sampledMessageCount: 10,
        usedMessageCount: 10,
        truncated: false,
        totalChunks: 2,
      });

      const queued: Awaited<ReturnType<typeof db.aiAnalysisJobs.createOrReuse>> =
        await db.aiAnalysisJobs.createOrReuse(input('queued question'), 8);
      if (!('job' in queued)) throw new Error('queued job was unexpectedly limited');

      const all: Awaited<ReturnType<typeof db.aiAnalysisJobs.listForOwner>> =
        await db.aiAnalysisJobs.listForOwner(BOOTSTRAP_OWNER_ID, { limit: 10, offset: 0 });
      assert.equal(all.total, 2);
      assert.deepEqual(
        new Set(all.jobs.map((job) => job.question)),
        new Set(['queued question', 'completed question']),
      );
      const completedRow: AiAnalysisJob | undefined = all.jobs.find(
        (job) => job.question === 'completed question',
      );
      assert.equal(completedRow?.content, 'completed answer');
      assert.equal(completedRow?.totalChunks, 2);

      const filtered: Awaited<ReturnType<typeof db.aiAnalysisJobs.listForOwner>> =
        await db.aiAnalysisJobs.listForOwner(BOOTSTRAP_OWNER_ID, {
          kind: 'ask',
          status: 'succeeded',
          limit: 1,
          offset: 0,
        });
      assert.equal(filtered.total, 1);
      assert.equal(filtered.jobs[0]?.id, completed.job.id);

      const page: Awaited<ReturnType<typeof db.aiAnalysisJobs.listForOwner>> =
        await db.aiAnalysisJobs.listForOwner(BOOTSTRAP_OWNER_ID, { limit: 1, offset: 1 });
      assert.equal(page.total, 2);
      assert.equal(page.jobs.length, 1);
      assert.equal(page.jobs[0]?.id, all.jobs[1]?.id);

      const other: Awaited<ReturnType<typeof db.aiAnalysisJobs.listForOwner>> =
        await db.aiAnalysisJobs.listForOwner('other-owner', { limit: 10, offset: 0 });
      assert.equal(other.total, 0);
      assert.equal(other.jobs.length, 0);
    } finally {
      await db.close();
    }
  });

  test('deduplicates identical active requests and enforces the owner queue budget', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase({ poolMax: 4 });
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'ai-job-account',
        profileDir: '/tmp/ai-job-account',
      });
      await db.groups.upsertGroup('ai-job-account', 'ai-job-group', 'AI Jobs');

      const first: Awaited<ReturnType<typeof db.aiAnalysisJobs.createOrReuse>> =
        await db.aiAnalysisJobs.createOrReuse(input('first question'), 2);
      assert.equal('job' in first && first.reused, false);
      if (!('job' in first)) throw new Error('first job was unexpectedly limited');
      assert.equal(await db.aiAnalysisJobs.hasAvailableSlot(BOOTSTRAP_OWNER_ID, 2), true);

      const duplicate: Awaited<ReturnType<typeof db.aiAnalysisJobs.createOrReuse>> =
        await db.aiAnalysisJobs.createOrReuse(input('first question'), 2);
      assert.equal('job' in duplicate && duplicate.reused, true);
      if (!('job' in duplicate)) throw new Error('duplicate job was unexpectedly limited');
      assert.equal(duplicate.job.id, first.job.id);

      const second: Awaited<ReturnType<typeof db.aiAnalysisJobs.createOrReuse>> =
        await db.aiAnalysisJobs.createOrReuse(input('second question'), 2);
      assert.equal('job' in second && second.reused, false);
      assert.equal('limited' in second, false);
      assert.equal(await db.aiAnalysisJobs.hasAvailableSlot(BOOTSTRAP_OWNER_ID, 2), false);

      const limited: Awaited<ReturnType<typeof db.aiAnalysisJobs.createOrReuse>> =
        await db.aiAnalysisJobs.createOrReuse(input('third question'), 2);
      assert.deepEqual(limited, { limited: true });
    } finally {
      await db.close();
    }
  });

  test('serializes concurrent admissions for one owner', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase({ poolMax: 4 });
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'ai-job-account',
        profileDir: '/tmp/ai-job-account',
      });
      await db.groups.upsertGroup('ai-job-account', 'ai-job-group', 'AI Jobs');

      const results: [CreateAiAnalysisJobResult, CreateAiAnalysisJobResult] = await Promise.all([
        db.aiAnalysisJobs.createOrReuse(input('parallel one'), 1),
        db.aiAnalysisJobs.createOrReuse(input('parallel two'), 1),
      ]);
      assert.equal(results.filter((result) => 'job' in result).length, 1);
      assert.equal(results.filter((result) => 'limited' in result).length, 1);
    } finally {
      await db.close();
    }
  });

  test('enforces cluster-wide running concurrency and keeps Bot jobs read-only', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase({ poolMax: 4 });
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'ai-job-account',
        profileDir: '/tmp/ai-job-account',
      });
      await db.groups.upsertGroup('ai-job-account', 'ai-job-group', 'AI Jobs');
      const web: Awaited<ReturnType<typeof db.aiAnalysisJobs.createOrReuse>> =
        await db.aiAnalysisJobs.createOrReuse({ ...input('same question'), allowSend: true }, 4);
      const bot: Awaited<ReturnType<typeof db.aiAnalysisJobs.createOrReuse>> =
        await db.aiAnalysisJobs.createOrReuse({ ...input('same question'), allowSend: false }, 4);
      if (!('job' in web) || !('job' in bot)) throw new Error('jobs were unexpectedly limited');
      assert.notEqual(web.job.id, bot.job.id);
      assert.equal(web.job.allowSend, true);
      assert.equal(bot.job.allowSend, false);

      assert.equal(await db.aiAnalysisJobs.claimWithinGlobalLimit(web.job.id, 1, false), undefined);
      const botClaim: Awaited<ReturnType<typeof db.aiAnalysisJobs.claimWithinGlobalLimit>> =
        await db.aiAnalysisJobs.claimWithinGlobalLimit(bot.job.id, 1, false);
      assert.ok(botClaim);
      assert.equal(botClaim.runAttempts, 1);
      assert.equal(await db.aiAnalysisJobs.claimWithinGlobalLimit(web.job.id, 1, true), undefined);
      assert.equal((await db.aiAnalysisJobs.listQueued(10)).length, 1);
      assert.equal((await db.aiAnalysisJobs.listQueued(10, false)).length, 0);
    } finally {
      await db.close();
    }
  });

  test('only requeues running jobs after a durable stale threshold', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'ai-job-account',
        profileDir: '/tmp/ai-job-account',
      });
      await db.groups.upsertGroup('ai-job-account', 'ai-job-group', 'AI Jobs');
      const created: Awaited<ReturnType<typeof db.aiAnalysisJobs.createOrReuse>> =
        await db.aiAnalysisJobs.createOrReuse(input('stale question'), 2);
      if (!('job' in created)) throw new Error('stale job was unexpectedly limited');
      const running: Awaited<ReturnType<typeof db.aiAnalysisJobs.claim>> = await db.aiAnalysisJobs.claim(
        created.job.id,
      );
      assert.ok(running);
      assert.ok(running?.claimToken);
      assert.equal(
        await db.aiAnalysisJobs.requeueStale(
          created.job.id,
          BOOTSTRAP_OWNER_ID,
          (running?.updatedAt ?? 0) - 1,
        ),
        undefined,
      );
      const requeued: Awaited<ReturnType<typeof db.aiAnalysisJobs.requeueStale>> =
        await db.aiAnalysisJobs.requeueStale(
          created.job.id,
          BOOTSTRAP_OWNER_ID,
          (running?.updatedAt ?? 0) + 1,
        );
      assert.equal(requeued?.status, 'queued');
      assert.equal(requeued?.claimToken, null);
    } finally {
      await db.close();
    }
  });

  test('rejects terminal writes from a worker after its stale lease was replaced', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'ai-job-account',
        profileDir: '/tmp/ai-job-account',
      });
      await db.groups.upsertGroup('ai-job-account', 'ai-job-group', 'AI Jobs');
      const created: Awaited<ReturnType<typeof db.aiAnalysisJobs.createOrReuse>> =
        await db.aiAnalysisJobs.createOrReuse(input('lease replacement'), 2);
      if (!('job' in created)) throw new Error('lease job was unexpectedly limited');
      const first: Awaited<ReturnType<typeof db.aiAnalysisJobs.claim>> = await db.aiAnalysisJobs.claim(
        created.job.id,
      );
      assert.ok(first?.claimToken);
      await db.aiAnalysisJobs.requeueStale(created.job.id, BOOTSTRAP_OWNER_ID, (first?.updatedAt ?? 0) + 1);
      const second: Awaited<ReturnType<typeof db.aiAnalysisJobs.claim>> = await db.aiAnalysisJobs.claim(
        created.job.id,
      );
      assert.ok(second?.claimToken);
      assert.notEqual(second?.claimToken, first?.claimToken);
      const output: {
        content: string;
        model: string;
        messageCount: number;
        sampledMessageCount: number;
        usedMessageCount: number;
        truncated: boolean;
        totalChunks: number;
      } = {
        content: 'answer',
        model: 'test-model',
        messageCount: 10,
        sampledMessageCount: 10,
        usedMessageCount: 10,
        truncated: false,
        totalChunks: 1,
      };
      assert.equal(await db.aiAnalysisJobs.succeed(created.job.id, first!.claimToken!, output), false);
      assert.equal(await db.aiAnalysisJobs.succeed(created.job.id, second!.claimToken!, output), true);
    } finally {
      await db.close();
    }
  });

  test('includes prompt template and profile snapshots in active-job identity', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'ai-job-account',
        profileDir: '/tmp/ai-job-account',
      });
      await db.groups.upsertGroup('ai-job-account', 'ai-job-group', 'AI Jobs');
      const base: CreateAiAnalysisJobInput = input('identity prompt');
      const one: Awaited<ReturnType<typeof db.aiAnalysisJobs.createOrReuse>> =
        await db.aiAnalysisJobs.createOrReuse(
          { ...base, promptTemplateVersion: 1, promptProfileId: 'profile-1', promptProfileVersion: 1 },
          8,
        );
      const two: Awaited<ReturnType<typeof db.aiAnalysisJobs.createOrReuse>> =
        await db.aiAnalysisJobs.createOrReuse(
          { ...base, promptTemplateVersion: 2, promptProfileId: 'profile-1', promptProfileVersion: 1 },
          8,
        );
      const three: Awaited<ReturnType<typeof db.aiAnalysisJobs.createOrReuse>> =
        await db.aiAnalysisJobs.createOrReuse(
          { ...base, promptTemplateVersion: 2, promptProfileId: 'profile-2', promptProfileVersion: 1 },
          8,
        );
      assert.ok('job' in one && 'job' in two && 'job' in three);
      assert.notEqual(one.job.id, two.job.id);
      assert.notEqual(two.job.id, three.job.id);
    } finally {
      await db.close();
    }
  });
});
