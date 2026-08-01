import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import { createTestDatabase } from '../../db/testing.js';
import { AiSummaryScheduleScheduler } from './ai-summary-scheduler.js';

describe('AiSummaryScheduleScheduler', () => {
  test('submits exactly one previous-day summary when a daily schedule becomes due', async () => {
    const db = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'daily-summary-account',
        profileDir: '/tmp/daily-summary-account',
      });
      await db.groups.upsertGroup('daily-summary-account', 'daily-summary-group', 'Daily summary group');
      await db.aiSummarySchedules.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'daily-summary-account',
        groupId: 'daily-summary-group',
        timeZone: 'Asia/Shanghai',
        scheduledTime: '00:10',
        prompt: '只列出已确认的待办。',
        nextRunDate: '2026-08-02',
      });

      const submissions: Array<{ summaryDate: string; prompt: string | null }> = [];
      const scheduler = new AiSummaryScheduleScheduler({
        db,
        submit: async (schedule, summaryDate) => {
          submissions.push({ summaryDate, prompt: schedule.prompt });
          const job = await db.aiAnalysisJobs.create({
            ownerUserId: schedule.ownerUserId,
            accountId: schedule.accountId,
            groupId: schedule.groupId,
            fromDate: summaryDate,
            toDate: summaryDate,
            kind: 'summary',
            messageCount: 1,
            sampledMessageCount: 1,
            truncated: false,
          });
          return { kind: 'submitted', jobId: job.id };
        },
      });
      const beforeDue = Math.floor(Date.parse('2026-08-02T00:09:00+08:00') / 1000);
      const atDue = Math.floor(Date.parse('2026-08-02T00:10:00+08:00') / 1000);

      await scheduler.tick(beforeDue);
      await scheduler.tick(atDue);
      await scheduler.tick(atDue);

      assert.deepEqual(submissions, [{ summaryDate: '2026-08-01', prompt: '只列出已确认的待办。' }]);
    } finally {
      await db.close();
    }
  });

  test('converges concurrent Viewer ticks on one durable schedule run', async () => {
    const db = await createTestDatabase({ poolMax: 4 });
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'concurrent-summary-account',
        profileDir: '/tmp/concurrent-summary-account',
      });
      await db.groups.upsertGroup('concurrent-summary-account', 'concurrent-summary-group', 'Concurrent summary group');
      await db.aiSummarySchedules.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'concurrent-summary-account',
        groupId: 'concurrent-summary-group',
        timeZone: 'Asia/Shanghai',
        scheduledTime: '00:10',
        nextRunDate: '2026-08-02',
      });

      let submissionCount = 0;
      const submit = async (schedule: { ownerUserId: string; accountId: string; groupId: string }, summaryDate: string) => {
        submissionCount += 1;
        const job = await db.aiAnalysisJobs.create({
          ownerUserId: schedule.ownerUserId,
          accountId: schedule.accountId,
          groupId: schedule.groupId,
          fromDate: summaryDate,
          toDate: summaryDate,
          kind: 'summary',
          messageCount: 1,
          sampledMessageCount: 1,
          truncated: false,
        });
        return { kind: 'submitted' as const, jobId: job.id };
      };
      const first = new AiSummaryScheduleScheduler({ db, submit });
      const second = new AiSummaryScheduleScheduler({ db, submit });
      const atDue = Math.floor(Date.parse('2026-08-02T00:10:00+08:00') / 1000);

      await Promise.all([first.tick(atDue), second.tick(atDue)]);

      assert.equal(submissionCount, 1);
    } finally {
      await db.close();
    }
  });

  test('catches up all logical days missed while the Viewer was stopped', async () => {
    const db = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'catchup-summary-account',
        profileDir: '/tmp/catchup-summary-account',
      });
      await db.groups.upsertGroup('catchup-summary-account', 'catchup-summary-group', 'Catch-up summary group');
      const schedule = await db.aiSummarySchedules.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'catchup-summary-account',
        groupId: 'catchup-summary-group',
        timeZone: 'Asia/Shanghai',
        scheduledTime: '00:10',
        nextRunDate: '2026-08-01',
      });
      const submissions: string[] = [];
      const scheduler = new AiSummaryScheduleScheduler({
        db,
        submit: async (candidate, summaryDate) => {
          submissions.push(summaryDate);
          const job = await db.aiAnalysisJobs.create({
            ownerUserId: candidate.ownerUserId,
            accountId: candidate.accountId,
            groupId: candidate.groupId,
            fromDate: summaryDate,
            toDate: summaryDate,
            kind: 'summary',
            messageCount: 1,
            sampledMessageCount: 1,
            truncated: false,
          });
          return { kind: 'submitted', jobId: job.id };
        },
      });
      const afterRestart = Math.floor(Date.parse('2026-08-02T00:10:00+08:00') / 1000);

      await scheduler.tick(afterRestart);
      await scheduler.tick(afterRestart);
      await scheduler.tick(afterRestart);

      assert.deepEqual(submissions, ['2026-07-31', '2026-08-01']);
      assert.equal((await db.aiSummarySchedules.getForOwner(schedule.id, BOOTSTRAP_OWNER_ID))?.nextRunDate, '2026-08-03');
    } finally {
      await db.close();
    }
  });

  test('resumes a submitted digest job left queued by a Viewer restart', async () => {
    const db = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'resume-summary-account',
        profileDir: '/tmp/resume-summary-account',
      });
      await db.groups.upsertGroup('resume-summary-account', 'resume-summary-group', 'Resume summary group');
      const schedule = await db.aiSummarySchedules.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'resume-summary-account',
        groupId: 'resume-summary-group',
        timeZone: 'Asia/Shanghai',
        scheduledTime: '00:10',
        nextRunDate: '2099-01-01',
      });
      const now = Math.floor(Date.parse('2026-08-02T00:10:00+08:00') / 1000);
      const run = await db.aiSummarySchedules.triggerForOwner(schedule.id, BOOTSTRAP_OWNER_ID, now);
      assert.ok(run);
      const job = await db.aiAnalysisJobs.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: schedule.accountId,
        groupId: schedule.groupId,
        fromDate: run.summaryDate,
        toDate: run.summaryDate,
        kind: 'summary',
        messageCount: 1,
        sampledMessageCount: 1,
        truncated: false,
      });
      assert.ok(await db.aiSummarySchedules.claimRunnableRun(run.id, now));
      await db.aiSummarySchedules.markRunSubmitted(run.id, job.id, now);

      const resumed: Array<{ jobId: string; ownerUserId: string }> = [];
      const scheduler = new AiSummaryScheduleScheduler({
        db,
        submit: async () => ({ kind: 'skipped' as const }),
        resumeSubmittedJob: async (jobId, ownerUserId) => {
          resumed.push({ jobId, ownerUserId });
          await db.aiAnalysisJobs.claim(jobId);
        },
      });
      await scheduler.tick(now);
      await scheduler.tick(now);

      assert.deepEqual(resumed, [{ jobId: job.id, ownerUserId: BOOTSTRAP_OWNER_ID }]);
    } finally {
      await db.close();
    }
  });
});
