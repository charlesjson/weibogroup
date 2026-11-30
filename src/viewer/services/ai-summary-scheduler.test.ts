import type { ResolvedLlmConfig } from '../../ai-analysis/llm-settings.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import { createTestDatabase } from '../../db/testing.js';
import { AiSummaryScheduleScheduler } from '../../ai-analysis/ai-summary-scheduler.js';
import { submitAiAnalysisJob } from '../../ai-analysis/ai-analysis-submission.js';
import type { AiAnalysisContext } from '../../ai-analysis/ai-analysis-context.js';

describe('AiSummaryScheduleScheduler', () => {
  for (const terminalStatus of ['succeeded', 'failed'] as const) {
    test(
      terminalStatus === 'succeeded'
        ? 'reuses a completed job after schedule submission was interrupted before run bookkeeping'
        : 'reuses a failed job on automatic recovery but creates a new job after explicit manual retry',
      async () => {
        const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
        try {
          await db.accounts.upsertAccount({
            ownerUserId: BOOTSTRAP_OWNER_ID,
            accountId: 'interrupted-account',
            profileDir: '/tmp/interrupted-account',
          });
          await db.groups.upsertGroup('interrupted-account', 'interrupted-group', 'Interrupted group');
          await db.messages.upsertMessage({
            accountId: 'interrupted-account',
            groupId: 'interrupted-group',
            messageId: 'evidence-1',
            messageTime: Date.parse('2026-08-01T12:00:00Z') / 1000,
            content: 'A message for the daily digest',
            rawJson: {},
          });
          const schedule: Awaited<ReturnType<typeof db.aiSummarySchedules.create>> =
            await db.aiSummarySchedules.create({
              ownerUserId: BOOTSTRAP_OWNER_ID,
              accountId: 'interrupted-account',
              groupId: 'interrupted-group',
              timeZone: 'UTC',
              scheduledTime: '00:10',
              nextRunDate: '2026-08-02',
            });
          const llm: ResolvedLlmConfig = {
            enabled: true,
            configured: true,
            provider: 'custom',
            protocol: 'chat-completions',
            baseUrl: 'https://mock.invalid/v1',
            model: 'mock-model',
            apiKey: 'mock-key',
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
          const context = { db, config: { timezone: 'UTC', llm } } as unknown as AiAnalysisContext;
          const submittedIds: string[] = [];
          const scheduler: AiSummaryScheduleScheduler = new AiSummaryScheduleScheduler({
            db,
            submit: async (candidate, summaryDate, scheduleRunId) => {
              const result: Awaited<ReturnType<typeof submitAiAnalysisJob>> = await submitAiAnalysisJob({
                body: {
                  accountId: candidate.accountId,
                  groupId: candidate.groupId,
                  from: summaryDate,
                  to: summaryDate,
                },
                ownerUserId: candidate.ownerUserId,
                kind: 'summary',
                timeZone: candidate.timeZone,
                scheduleRunId,
                allowSend: false,
                context,
                llmConfig: llm,
                startJob: () => undefined,
              });
              assert.equal(result.ok, true);
              if (!result.ok) throw new Error('submission failed');
              submittedIds.push(result.job.id);
              if (submittedIds.length === 1) throw new Error('interrupted after the job commit');
              return { kind: 'submitted', jobId: result.job.id };
            },
          });
          const atDue: number = Date.parse('2026-08-02T00:10:00Z') / 1000;
          await scheduler.tick(atDue);
          const running: Awaited<ReturnType<typeof db.aiAnalysisJobs.claim>> = await db.aiAnalysisJobs.claim(
            submittedIds[0]!,
          );
          assert.ok(running?.claimToken);
          if (terminalStatus === 'succeeded') {
            await db.aiAnalysisJobs.succeed(running.id, running.claimToken, {
              content: 'Finished daily digest',
              model: 'mock-model',
              messageCount: 1,
              sampledMessageCount: 1,
              usedMessageCount: 1,
              truncated: false,
              totalChunks: 1,
            });
          } else {
            await db.aiAnalysisJobs.fail(
              running.id,
              running.claimToken,
              'LLM_PROVIDER_ERROR',
              'simulated provider failure',
            );
          }
          await scheduler.tick(atDue + 301);
          const jobs: Awaited<ReturnType<typeof db.aiAnalysisJobs.listForOwner>> =
            await db.aiAnalysisJobs.listForOwner(BOOTSTRAP_OWNER_ID);
          const runs: Awaited<ReturnType<typeof db.aiSummarySchedules.listRunsForOwner>> =
            await db.aiSummarySchedules.listRunsForOwner(schedule.id, BOOTSTRAP_OWNER_ID, 10);
          assert.equal(jobs.total, 1);
          assert.deepEqual(submittedIds, [running.id, running.id]);
          assert.equal(runs.length, 1);
          assert.equal(runs[0]?.jobId, running.id);
          assert.equal(runs[0]?.status, 'submitted');
          assert.equal(jobs.jobs[0]?.status, terminalStatus);
          if (terminalStatus === 'failed') {
            const retry: Awaited<ReturnType<typeof db.aiSummarySchedules.triggerForOwner>> =
              await db.aiSummarySchedules.triggerForOwner(schedule.id, BOOTSTRAP_OWNER_ID, atDue + 302);
            assert.equal(retry?.id, runs[0]?.id);
            assert.equal(retry?.status, 'pending');
            await scheduler.tick(atDue + 303);
            assert.equal(submittedIds.length, 3);
            assert.notEqual(submittedIds[2], running.id);
            assert.equal((await db.aiAnalysisJobs.listForOwner(BOOTSTRAP_OWNER_ID)).total, 2);
            const failedJob: Awaited<ReturnType<typeof db.aiAnalysisJobs.getForOwner>> =
              await db.aiAnalysisJobs.getForOwner(running.id, BOOTSTRAP_OWNER_ID);
            assert.equal(failedJob?.status, 'failed');
            assert.equal(failedJob?.scheduleRunId, null);
            const retriedJob: Awaited<ReturnType<typeof db.aiAnalysisJobs.findForScheduleRun>> =
              await db.aiAnalysisJobs.findForScheduleRun(retry!.id, BOOTSTRAP_OWNER_ID);
            assert.equal(retriedJob?.id, submittedIds[2]);
            assert.equal(retriedJob?.status, 'queued');
          }
        } finally {
          await db.close();
        }
      },
    );
  }

  test('submits exactly one previous-day summary when a daily schedule becomes due', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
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
      const scheduler: AiSummaryScheduleScheduler = new AiSummaryScheduleScheduler({
        db,
        submit: async (schedule, summaryDate) => {
          submissions.push({ summaryDate, prompt: schedule.prompt });
          const job: Awaited<ReturnType<typeof db.aiAnalysisJobs.create>> = await db.aiAnalysisJobs.create({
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
      const beforeDue: number = Math.floor(Date.parse('2026-08-02T00:09:00+08:00') / 1000);
      const atDue: number = Math.floor(Date.parse('2026-08-02T00:10:00+08:00') / 1000);

      await scheduler.tick(beforeDue);
      await scheduler.tick(atDue);
      await scheduler.tick(atDue);

      assert.deepEqual(submissions, [{ summaryDate: '2026-08-01', prompt: '只列出已确认的待办。' }]);
    } finally {
      await db.close();
    }
  });

  test('converges concurrent Viewer ticks on one durable schedule run', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase({ poolMax: 4 });
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'concurrent-summary-account',
        profileDir: '/tmp/concurrent-summary-account',
      });
      await db.groups.upsertGroup(
        'concurrent-summary-account',
        'concurrent-summary-group',
        'Concurrent summary group',
      );
      await db.aiSummarySchedules.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'concurrent-summary-account',
        groupId: 'concurrent-summary-group',
        timeZone: 'Asia/Shanghai',
        scheduledTime: '00:10',
        nextRunDate: '2026-08-02',
      });

      let submissionCount: number = 0;
      const submit = async (
        schedule: { ownerUserId: string; accountId: string; groupId: string },
        summaryDate: string,
      ): Promise<{ kind: 'submitted'; jobId: string }> => {
        submissionCount += 1;
        const job: Awaited<ReturnType<typeof db.aiAnalysisJobs.create>> = await db.aiAnalysisJobs.create({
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
      const first: AiSummaryScheduleScheduler = new AiSummaryScheduleScheduler({ db, submit });
      const second: AiSummaryScheduleScheduler = new AiSummaryScheduleScheduler({ db, submit });
      const atDue: number = Math.floor(Date.parse('2026-08-02T00:10:00+08:00') / 1000);

      await Promise.all([first.tick(atDue), second.tick(atDue)]);

      assert.equal(submissionCount, 1);
    } finally {
      await db.close();
    }
  });

  test('catches up all logical days missed while the Viewer was stopped', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'catchup-summary-account',
        profileDir: '/tmp/catchup-summary-account',
      });
      await db.groups.upsertGroup(
        'catchup-summary-account',
        'catchup-summary-group',
        'Catch-up summary group',
      );
      const schedule: Awaited<ReturnType<typeof db.aiSummarySchedules.create>> =
        await db.aiSummarySchedules.create({
          ownerUserId: BOOTSTRAP_OWNER_ID,
          accountId: 'catchup-summary-account',
          groupId: 'catchup-summary-group',
          timeZone: 'Asia/Shanghai',
          scheduledTime: '00:10',
          nextRunDate: '2026-08-01',
        });
      const submissions: string[] = [];
      const scheduler: AiSummaryScheduleScheduler = new AiSummaryScheduleScheduler({
        db,
        submit: async (candidate, summaryDate) => {
          submissions.push(summaryDate);
          const job: Awaited<ReturnType<typeof db.aiAnalysisJobs.create>> = await db.aiAnalysisJobs.create({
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
      const afterRestart: number = Math.floor(Date.parse('2026-08-02T00:10:00+08:00') / 1000);

      await scheduler.tick(afterRestart);
      await scheduler.tick(afterRestart);
      await scheduler.tick(afterRestart);

      assert.deepEqual(submissions, ['2026-07-31', '2026-08-01']);
      assert.equal(
        (await db.aiSummarySchedules.getForOwner(schedule.id, BOOTSTRAP_OWNER_ID))?.nextRunDate,
        '2026-08-03',
      );
    } finally {
      await db.close();
    }
  });

  test('resumes a submitted digest job left queued by a Viewer restart', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'resume-summary-account',
        profileDir: '/tmp/resume-summary-account',
      });
      await db.groups.upsertGroup('resume-summary-account', 'resume-summary-group', 'Resume summary group');
      const schedule: Awaited<ReturnType<typeof db.aiSummarySchedules.create>> =
        await db.aiSummarySchedules.create({
          ownerUserId: BOOTSTRAP_OWNER_ID,
          accountId: 'resume-summary-account',
          groupId: 'resume-summary-group',
          timeZone: 'Asia/Shanghai',
          scheduledTime: '00:10',
          nextRunDate: '2099-01-01',
        });
      const now: number = Math.floor(Date.parse('2026-08-02T00:10:00+08:00') / 1000);
      const run: Awaited<ReturnType<typeof db.aiSummarySchedules.triggerForOwner>> =
        await db.aiSummarySchedules.triggerForOwner(schedule.id, BOOTSTRAP_OWNER_ID, now);
      assert.ok(run);
      const job: Awaited<ReturnType<typeof db.aiAnalysisJobs.create>> = await db.aiAnalysisJobs.create({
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
      const scheduler: AiSummaryScheduleScheduler = new AiSummaryScheduleScheduler({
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
