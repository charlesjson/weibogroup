import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createTestDatabase } from '../testing.js';
import { BOOTSTRAP_OWNER_ID } from '../ownership.js';

describe('AiSummarySchedulesRepo manual trigger recovery', () => {
  test('requeues a same-day trigger after its submitted AI job failed', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'schedule-retry-account',
        profileDir: '/tmp/schedule-retry-account',
      });
      await db.groups.upsertGroup('schedule-retry-account', 'schedule-retry-group', 'Schedule Retry Group');
      const schedule: Awaited<ReturnType<typeof db.aiSummarySchedules.create>> =
        await db.aiSummarySchedules.create({
          ownerUserId: BOOTSTRAP_OWNER_ID,
          accountId: 'schedule-retry-account',
          groupId: 'schedule-retry-group',
          timeZone: 'Asia/Shanghai',
          scheduledTime: '00:10',
          nextRunDate: '2099-01-01',
        });
      const now: number = Math.floor(Date.parse('2026-08-10T12:00:00+08:00') / 1000);
      const first: Awaited<ReturnType<typeof db.aiSummarySchedules.triggerForOwner>> =
        await db.aiSummarySchedules.triggerForOwner(schedule.id, BOOTSTRAP_OWNER_ID, now);
      assert.ok(first);
      const claimed: Awaited<ReturnType<typeof db.aiSummarySchedules.claimRunnableRun>> =
        await db.aiSummarySchedules.claimRunnableRun(first.id, now);
      assert.ok(claimed);
      const job: Awaited<ReturnType<typeof db.aiAnalysisJobs.create>> = await db.aiAnalysisJobs.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'schedule-retry-account',
        groupId: 'schedule-retry-group',
        fromDate: first.summaryDate,
        toDate: first.summaryDate,
        kind: 'summary',
        messageCount: 1,
        sampledMessageCount: 1,
        truncated: false,
      });
      const running: Awaited<ReturnType<typeof db.aiAnalysisJobs.claim>> = await db.aiAnalysisJobs.claim(
        job.id,
      );
      assert.ok(running);
      assert.ok(running.claimToken);
      await db.aiAnalysisJobs.fail(
        job.id,
        running.claimToken,
        'LLM_PROVIDER_OUTPUT_TRUNCATED',
        'provider output truncated',
      );
      await db.aiSummarySchedules.markRunSubmitted(first.id, job.id, now);

      const retry: Awaited<ReturnType<typeof db.aiSummarySchedules.triggerForOwner>> =
        await db.aiSummarySchedules.triggerForOwner(schedule.id, BOOTSTRAP_OWNER_ID, now + 1);
      assert.ok(retry);
      assert.equal(retry.id, first.id);
      assert.equal(retry.status, 'pending');
      assert.equal(retry.jobId, null);
      assert.equal(retry.nextAttemptAt, now + 1);
    } finally {
      await db.close();
    }
  });
});
