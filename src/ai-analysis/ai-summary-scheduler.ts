import type { ChatDatabase } from '../db/index.js';
import type { AiSummarySchedule, RunnableAiSummaryScheduleRun } from '../db/repo/ai-summary-schedules.js';
import { rootLogger } from '../logger.js';
import { addCalendarDays, localScheduleClock } from '../ai-summary-schedules/time.js';

const SCHEDULER_INTERVAL_MS = 60_000 satisfies number;
const STALE_RUN_SECONDS: number = 5 * 60;
const MAX_RUNNABLE_RUNS_PER_TICK = 20 satisfies number;

export type ScheduledSummarySubmissionResult =
  | { kind: 'submitted'; jobId: string }
  | { kind: 'skipped'; error?: string }
  | { kind: 'deferred'; error: string; delaySeconds?: number };

export interface AiSummaryScheduleSchedulerOptions {
  db: ChatDatabase;
  submit: (
    schedule: AiSummarySchedule,
    summaryDate: string,
    scheduleRunId: string,
  ) => Promise<ScheduledSummarySubmissionResult>;
  /** Restarts an AI job that survived schedule submission but lost its runner. */
  resumeSubmittedJob?: (jobId: string, ownerUserId: string, now: number) => Promise<void>;
}

function isDue(schedule: AiSummarySchedule, now: number): boolean {
  const clock: ReturnType<typeof localScheduleClock> = localScheduleClock(now, schedule.timeZone);
  return (
    schedule.nextRunDate < clock.date ||
    (schedule.nextRunDate === clock.date && clock.time >= schedule.scheduledTime)
  );
}

function retryDelaySeconds(result: Extract<ScheduledSummarySubmissionResult, { kind: 'deferred' }>): number {
  return Math.max(30, Math.min(Math.floor(result.delaySeconds ?? 300), 60 * 60));
}

/**
 * Converts durable daily schedules into existing AI summary jobs. Definitions,
 * logical run dates and retry state stay in PostgreSQL; this process only
 * coordinates due work and can safely restart or run beside another Viewer.
 */
export class AiSummaryScheduleScheduler {
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking: boolean = false;

  constructor(private readonly options: AiSummaryScheduleSchedulerOptions) {}

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval((): void => {
      void this.tick().catch((error: unknown): void => {
        rootLogger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          'AI summary schedule tick failed',
        );
      });
    }, SCHEDULER_INTERVAL_MS);
    this.timer.unref?.();
    void this.tick().catch((error: unknown): void => {
      rootLogger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'AI summary schedule initial tick failed',
      );
    });
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  async tick(atEpochSeconds?: number): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      // PostgreSQL is the durable clock source, matching the collector's job
      // leases and avoiding one skewed Viewer process advancing a daily date.
      const now: number = atEpochSeconds ?? (await this.options.db.groups.currentEpoch());
      await this.options.db.aiSummarySchedules.requeueStaleRuns(now - STALE_RUN_SECONDS, now);
      if (this.options.resumeSubmittedJob) {
        const jobs: Awaited<
          ReturnType<typeof this.options.db.aiSummarySchedules.listRecoverableSubmittedJobs>
        > = await this.options.db.aiSummarySchedules.listRecoverableSubmittedJobs(
          now - STALE_RUN_SECONDS,
          MAX_RUNNABLE_RUNS_PER_TICK,
        );
        for (const job of jobs) {
          try {
            await this.options.resumeSubmittedJob(job.jobId, job.ownerUserId, now);
          } catch (error: unknown) {
            rootLogger.warn(
              { err: error instanceof Error ? error.message : String(error), jobId: job.jobId },
              'AI summary job resume failed',
            );
          }
        }
      }
      const schedules: AiSummarySchedule[] = await this.options.db.aiSummarySchedules.listEnabled();
      for (const schedule of schedules) {
        if (!isDue(schedule, now)) continue;
        await this.options.db.aiSummarySchedules.claimDueRun({
          scheduleId: schedule.id,
          expectedRunDate: schedule.nextRunDate,
          nextRunDate: addCalendarDays(schedule.nextRunDate, 1),
          summaryDate: addCalendarDays(schedule.nextRunDate, -1),
          now,
        });
      }
      const runs: RunnableAiSummaryScheduleRun[] = await this.options.db.aiSummarySchedules.listRunnableRuns(
        now,
        MAX_RUNNABLE_RUNS_PER_TICK,
      );
      for (const candidate of runs) await this.submit(candidate, now);
    } finally {
      this.ticking = false;
    }
  }

  private async submit(candidate: RunnableAiSummaryScheduleRun, now: number): Promise<void> {
    const claimed: Awaited<ReturnType<typeof this.options.db.aiSummarySchedules.claimRunnableRun>> =
      await this.options.db.aiSummarySchedules.claimRunnableRun(candidate.run.id, now);
    if (!claimed) return;
    try {
      const result: ScheduledSummarySubmissionResult = await this.options.submit(
        candidate.schedule,
        claimed.summaryDate,
        claimed.id,
      );
      if (result.kind === 'submitted') {
        await this.options.db.aiSummarySchedules.markRunSubmitted(claimed.id, result.jobId, now);
        return;
      }
      if (result.kind === 'skipped') {
        await this.options.db.aiSummarySchedules.markRunSkipped(claimed.id, result.error, now);
        return;
      }
      await this.options.db.aiSummarySchedules.deferRun(
        claimed.id,
        result.error,
        now + retryDelaySeconds(result),
        now,
      );
    } catch (error: unknown) {
      const message: string =
        error instanceof Error ? error.message : 'The scheduled summary could not be submitted';
      await this.options.db.aiSummarySchedules.deferRun(claimed.id, message, now + 300, now);
    }
  }
}
