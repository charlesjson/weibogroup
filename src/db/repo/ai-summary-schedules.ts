import { and, asc, desc, eq, inArray, lt, lte, or, sql, type SQLWrapper } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  accounts,
  aiAnalysisJobs,
  aiPromptProfiles,
  aiSummaryScheduleRuns,
  aiSummarySchedules,
  groups,
} from '../schema.js';
import type * as schema from '../schema.js';
import { addCalendarDays, localScheduleClock } from '../../ai-summary-schedules/time.js';

export interface AiSummarySchedule {
  id: string;
  ownerUserId: string;
  accountId: string;
  groupId: string;
  enabled: boolean;
  timeZone: string;
  scheduledTime: string;
  prompt: string | null;
  promptProfileId: string | null;
  nextRunDate: string;
  createdAt: number;
  updatedAt: number;
}

export interface CreateAiSummaryScheduleInput {
  ownerUserId: string;
  accountId: string;
  groupId: string;
  timeZone: string;
  scheduledTime: string;
  prompt?: string | null;
  promptProfileId?: string | null;
  nextRunDate: string;
}

export type AiSummaryScheduleRunStatus = 'pending' | 'running' | 'submitted' | 'skipped' | 'cancelled';

export interface AiSummaryScheduleRun {
  id: string;
  scheduleId: string;
  runDate: string;
  summaryDate: string;
  status: AiSummaryScheduleRunStatus;
  jobId: string | null;
  attempts: number;
  nextAttemptAt: number;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface DueScheduleRunInput {
  scheduleId: string;
  expectedRunDate: string;
  nextRunDate: string;
  summaryDate: string;
  now: number;
}

export interface UpdateAiSummaryScheduleInput {
  enabled?: boolean;
  timeZone?: string;
  scheduledTime?: string;
  prompt?: string | null;
  promptProfileId?: string | null;
  nextRunDate?: string;
}

export interface RunnableAiSummaryScheduleRun {
  schedule: AiSummarySchedule;
  run: AiSummaryScheduleRun;
}

export interface RecoverableAiSummaryScheduleJob {
  jobId: string;
  ownerUserId: string;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function fromRow(row: typeof aiSummarySchedules.$inferSelect): AiSummarySchedule {
  return {
    id: row.id,
    ownerUserId: row.ownerUserId,
    accountId: row.accountId,
    groupId: row.groupId,
    enabled: row.enabled === 1,
    timeZone: row.timeZone,
    scheduledTime: row.scheduledTime,
    prompt: row.prompt,
    promptProfileId: row.promptProfileId,
    nextRunDate: row.nextRunDate,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function runFromRow(row: typeof aiSummaryScheduleRuns.$inferSelect): AiSummaryScheduleRun {
  return {
    id: row.id,
    scheduleId: row.scheduleId,
    runDate: row.runDate,
    summaryDate: row.summaryDate,
    status: row.status as AiSummaryScheduleRunStatus,
    jobId: row.jobId,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt,
    error: row.error,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Durable, owner-scoped definitions for daily group-summary schedules. */
export class AiSummarySchedulesRepo {
  constructor(private readonly db: NodePgDatabase<typeof schema>) {}

  async create(input: CreateAiSummaryScheduleInput): Promise<AiSummarySchedule> {
    return this.db.transaction(async (tx) => {
      const ownedGroup: { accountId: string }[] = await tx
        .select({ accountId: groups.accountId })
        .from(groups)
        .innerJoin(accounts, eq(groups.accountId, accounts.accountId))
        .where(
          and(
            eq(groups.accountId, input.accountId),
            eq(groups.groupId, input.groupId),
            eq(accounts.ownerUserId, input.ownerUserId),
          ),
        )
        .limit(1);
      if (!ownedGroup[0]) throw new Error('AI summary schedules must reference a group owned by their owner');
      const promptProfileId: string | null = input.promptProfileId ?? null;
      if (promptProfileId !== null) {
        const ownedProfile: { id: string }[] = await tx
          .select({ id: aiPromptProfiles.id })
          .from(aiPromptProfiles)
          .where(
            and(
              eq(aiPromptProfiles.id, promptProfileId),
              eq(aiPromptProfiles.ownerUserId, input.ownerUserId),
            ),
          )
          .limit(1);
        if (!ownedProfile[0])
          throw new Error('AI summary schedule prompt profile must be owned by its owner');
      }
      const now: number = nowSeconds();
      const row = {
        id: randomUUID(),
        ...input,
        enabled: 1,
        prompt: input.prompt ?? null,
        promptProfileId,
        createdAt: now,
        updatedAt: now,
      } satisfies typeof aiSummarySchedules.$inferInsert;
      const inserted: (typeof aiSummarySchedules.$inferSelect)[] = await tx
        .insert(aiSummarySchedules)
        .values(row)
        .returning();
      const created: (typeof inserted)[number] = inserted[0];
      if (!created) throw new Error('failed to create AI summary schedule');
      return fromRow(created);
    });
  }

  async getForOwner(id: string, ownerUserId: string): Promise<AiSummarySchedule | undefined> {
    const rows: (typeof aiSummarySchedules.$inferSelect)[] = await this.db
      .select()
      .from(aiSummarySchedules)
      .where(and(eq(aiSummarySchedules.id, id), eq(aiSummarySchedules.ownerUserId, ownerUserId)))
      .limit(1);
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  async listForOwner(ownerUserId: string): Promise<AiSummarySchedule[]> {
    const rows: (typeof aiSummarySchedules.$inferSelect)[] = await this.db
      .select()
      .from(aiSummarySchedules)
      .where(eq(aiSummarySchedules.ownerUserId, ownerUserId))
      .orderBy(
        asc(aiSummarySchedules.scheduledTime),
        desc(aiSummarySchedules.updatedAt),
        asc(aiSummarySchedules.id),
      );
    return rows.map(fromRow);
  }

  async listForOwnerScope(options: {
    ownerUserId: string;
    accountId?: string;
    groupId?: string;
  }): Promise<AiSummarySchedule[]> {
    const rows: (typeof aiSummarySchedules.$inferSelect)[] = await this.db
      .select()
      .from(aiSummarySchedules)
      .where(
        and(
          eq(aiSummarySchedules.ownerUserId, options.ownerUserId),
          options.accountId ? eq(aiSummarySchedules.accountId, options.accountId) : undefined,
          options.groupId ? eq(aiSummarySchedules.groupId, options.groupId) : undefined,
        ),
      )
      .orderBy(
        asc(aiSummarySchedules.scheduledTime),
        desc(aiSummarySchedules.updatedAt),
        asc(aiSummarySchedules.id),
      );
    return rows.map(fromRow);
  }

  async updateForOwner(
    id: string,
    ownerUserId: string,
    input: UpdateAiSummaryScheduleInput,
  ): Promise<AiSummarySchedule | undefined> {
    return this.db.transaction(async (tx) => {
      const existing: (typeof aiSummarySchedules.$inferSelect)[] = await tx
        .select()
        .from(aiSummarySchedules)
        .where(and(eq(aiSummarySchedules.id, id), eq(aiSummarySchedules.ownerUserId, ownerUserId)))
        .limit(1)
        .for('update');
      if (!existing[0]) return undefined;
      if (input.promptProfileId !== undefined && input.promptProfileId !== null) {
        const ownedProfile: { id: string }[] = await tx
          .select({ id: aiPromptProfiles.id })
          .from(aiPromptProfiles)
          .where(
            and(
              eq(aiPromptProfiles.id, input.promptProfileId),
              eq(aiPromptProfiles.ownerUserId, ownerUserId),
            ),
          )
          .limit(1);
        if (!ownedProfile[0])
          throw new Error('AI summary schedule prompt profile must be owned by its owner');
      }
      const changes: Partial<typeof aiSummarySchedules.$inferInsert> = { updatedAt: nowSeconds() };
      if (input.enabled !== undefined) changes.enabled = input.enabled ? 1 : 0;
      if (input.timeZone !== undefined) changes.timeZone = input.timeZone;
      if (input.scheduledTime !== undefined) changes.scheduledTime = input.scheduledTime;
      if (input.prompt !== undefined) changes.prompt = input.prompt;
      if (input.promptProfileId !== undefined) changes.promptProfileId = input.promptProfileId;
      if (input.nextRunDate !== undefined) changes.nextRunDate = input.nextRunDate;
      const rows: (typeof aiSummarySchedules.$inferSelect)[] = await tx
        .update(aiSummarySchedules)
        .set(changes)
        .where(and(eq(aiSummarySchedules.id, id), eq(aiSummarySchedules.ownerUserId, ownerUserId)))
        .returning();
      return rows[0] ? fromRow(rows[0]) : undefined;
    });
  }

  async deleteForOwner(id: string, ownerUserId: string): Promise<boolean> {
    const rows: { id: string }[] = await this.db
      .delete(aiSummarySchedules)
      .where(and(eq(aiSummarySchedules.id, id), eq(aiSummarySchedules.ownerUserId, ownerUserId)))
      .returning({ id: aiSummarySchedules.id });
    return rows.length > 0;
  }

  async listEnabled(): Promise<AiSummarySchedule[]> {
    const rows: (typeof aiSummarySchedules.$inferSelect)[] = await this.db
      .select()
      .from(aiSummarySchedules)
      .where(eq(aiSummarySchedules.enabled, 1))
      .orderBy(
        asc(aiSummarySchedules.nextRunDate),
        asc(aiSummarySchedules.scheduledTime),
        asc(aiSummarySchedules.id),
      );
    return rows.map(fromRow);
  }

  /**
   * Atomically records one logical daily run and advances its parent schedule.
   * The transaction lock and unique (schedule_id, run_date) constraint make
   * competing Viewer instances converge on one run.
   */
  async claimDueRun(input: DueScheduleRunInput): Promise<AiSummaryScheduleRun | undefined> {
    return this.db.transaction(async (tx): Promise<AiSummaryScheduleRun | undefined> => {
      const schedules: (typeof aiSummarySchedules.$inferSelect)[] = await tx
        .select()
        .from(aiSummarySchedules)
        .where(
          and(
            eq(aiSummarySchedules.id, input.scheduleId),
            eq(aiSummarySchedules.enabled, 1),
            eq(aiSummarySchedules.nextRunDate, input.expectedRunDate),
          ),
        )
        .limit(1)
        .for('update');
      if (!schedules[0]) return undefined;
      const inserted: (typeof aiSummaryScheduleRuns.$inferSelect)[] = await tx
        .insert(aiSummaryScheduleRuns)
        .values({
          id: randomUUID(),
          scheduleId: input.scheduleId,
          runDate: input.expectedRunDate,
          summaryDate: input.summaryDate,
          status: 'pending',
          attempts: 0,
          nextAttemptAt: input.now,
          createdAt: input.now,
          updatedAt: input.now,
        })
        .onConflictDoNothing({
          target: [aiSummaryScheduleRuns.scheduleId, aiSummaryScheduleRuns.runDate],
        })
        .returning();
      const run: (typeof inserted)[number] = inserted[0];
      // A manual trigger can already have recorded this logical day. Advance
      // the schedule cursor in that case too, otherwise a later catch-up tick
      // would retry the same run date forever.
      await tx
        .update(aiSummarySchedules)
        .set({ nextRunDate: input.nextRunDate, updatedAt: input.now })
        .where(eq(aiSummarySchedules.id, input.scheduleId))
        .execute();
      return run ? runFromRow(run) : undefined;
    });
  }

  /**
   * Records the current local day as an immediately runnable summary run for
   * an enabled, owner-scoped schedule. A unique schedule/date constraint makes
   * repeated clicks and a concurrent due tick converge on one run.
   */
  async triggerForOwner(
    id: string,
    ownerUserId: string,
    now: number,
  ): Promise<AiSummaryScheduleRun | undefined> {
    return this.db.transaction(async (tx): Promise<AiSummaryScheduleRun | undefined> => {
      const schedules: (typeof aiSummarySchedules.$inferSelect)[] = await tx
        .select()
        .from(aiSummarySchedules)
        .where(
          and(
            eq(aiSummarySchedules.id, id),
            eq(aiSummarySchedules.ownerUserId, ownerUserId),
            eq(aiSummarySchedules.enabled, 1),
          ),
        )
        .limit(1)
        .for('update');
      const schedule: (typeof schedules)[number] = schedules[0];
      if (!schedule) return undefined;
      const local: ReturnType<typeof localScheduleClock> = localScheduleClock(now, schedule.timeZone);
      const inserted: (typeof aiSummaryScheduleRuns.$inferSelect)[] = await tx
        .insert(aiSummaryScheduleRuns)
        .values({
          id: randomUUID(),
          scheduleId: schedule.id,
          runDate: local.date,
          summaryDate: addCalendarDays(local.date, -1),
          status: 'pending',
          attempts: 0,
          nextAttemptAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({
          target: [aiSummaryScheduleRuns.scheduleId, aiSummaryScheduleRuns.runDate],
        })
        .returning();
      const run: {
        error: string | null;
        jobId: string | null;
        id: string;
        status: string;
        attempts: number;
        createdAt: number;
        updatedAt: number;
        scheduleId: string;
        runDate: string;
        summaryDate: string;
        nextAttemptAt: number;
      } =
        inserted[0] ??
        (
          await tx
            .select()
            .from(aiSummaryScheduleRuns)
            .where(
              and(
                eq(aiSummaryScheduleRuns.scheduleId, schedule.id),
                eq(aiSummaryScheduleRuns.runDate, local.date),
              ),
            )
            .limit(1)
        )[0];
      if (!run) throw new Error('failed to create or retrieve AI summary schedule run');
      if (!inserted[0] && run.status === 'submitted') {
        // A manual trigger is also the retry affordance for a schedule whose
        // submitted analysis job reached a terminal failure. Keep the one
        // logical run row (the schedule/date uniqueness fence) but detach the
        // failed job so the scheduler can submit a fresh analysis job.
        const submittedJob: { status: string } | undefined = run.jobId
          ? (
              await tx
                .select({ status: aiAnalysisJobs.status })
                .from(aiAnalysisJobs)
                .where(eq(aiAnalysisJobs.id, run.jobId))
                .limit(1)
            )[0]
          : undefined;
        if (!submittedJob || submittedJob.status === 'failed') {
          const reset: (typeof aiSummaryScheduleRuns.$inferSelect)[] = await tx
            .update(aiSummaryScheduleRuns)
            .set({
              status: 'pending',
              jobId: null,
              nextAttemptAt: now,
              error: null,
              updatedAt: now,
            })
            .where(and(eq(aiSummaryScheduleRuns.id, run.id), eq(aiSummaryScheduleRuns.status, 'submitted')))
            .returning();
          if (reset[0]) {
            if (run.jobId) {
              await tx
                .update(aiAnalysisJobs)
                .set({ scheduleRunId: null, updatedAt: now })
                .where(
                  and(
                    eq(aiAnalysisJobs.id, run.jobId),
                    eq(aiAnalysisJobs.ownerUserId, ownerUserId),
                    eq(aiAnalysisJobs.kind, 'summary'),
                    eq(aiAnalysisJobs.status, 'failed'),
                    eq(aiAnalysisJobs.scheduleRunId, run.id),
                  ),
                )
                .execute();
            }
            return runFromRow(reset[0]);
          }
        }
      }
      if (schedule.nextRunDate === local.date) {
        await tx
          .update(aiSummarySchedules)
          .set({
            nextRunDate: addCalendarDays(local.date, 1),
            updatedAt: now,
          })
          .where(eq(aiSummarySchedules.id, schedule.id))
          .execute();
      }
      return runFromRow(run);
    });
  }

  async listRunnableRuns(now: number, limit: number): Promise<RunnableAiSummaryScheduleRun[]> {
    const safeLimit: number = Math.max(1, Math.min(Math.floor(limit), 100));
    const rows: {
      schedule: typeof aiSummarySchedules.$inferSelect;
      run: typeof aiSummaryScheduleRuns.$inferSelect;
    }[] = await this.db
      .select({ schedule: aiSummarySchedules, run: aiSummaryScheduleRuns })
      .from(aiSummaryScheduleRuns)
      .innerJoin(aiSummarySchedules, eq(aiSummaryScheduleRuns.scheduleId, aiSummarySchedules.id))
      .where(
        and(
          eq(aiSummaryScheduleRuns.status, 'pending'),
          lte(aiSummaryScheduleRuns.nextAttemptAt, now),
          eq(aiSummarySchedules.enabled, 1),
        ),
      )
      .orderBy(
        asc(aiSummaryScheduleRuns.nextAttemptAt),
        asc(aiSummaryScheduleRuns.createdAt),
        asc(aiSummaryScheduleRuns.id),
      )
      .limit(safeLimit);
    return rows.map(({ schedule, run }) => ({ schedule: fromRow(schedule), run: runFromRow(run) }));
  }

  async claimRunnableRun(id: string, now: number): Promise<AiSummaryScheduleRun | undefined> {
    const activeScheduleIds = this.db
      .select({ id: aiSummarySchedules.id })
      .from(aiSummarySchedules)
      .where(eq(aiSummarySchedules.enabled, 1)) satisfies SQLWrapper;
    const rows: (typeof aiSummaryScheduleRuns.$inferSelect)[] = await this.db
      .update(aiSummaryScheduleRuns)
      .set({
        status: 'running',
        attempts: sql`${aiSummaryScheduleRuns.attempts} + 1`,
        updatedAt: now,
        error: null,
      })
      .where(
        and(
          eq(aiSummaryScheduleRuns.id, id),
          eq(aiSummaryScheduleRuns.status, 'pending'),
          inArray(aiSummaryScheduleRuns.scheduleId, activeScheduleIds),
        ),
      )
      .returning();
    return rows[0] ? runFromRow(rows[0]) : undefined;
  }

  async markRunSubmitted(id: string, jobId: string, now: number): Promise<void> {
    await this.db
      .update(aiSummaryScheduleRuns)
      .set({
        status: 'submitted',
        jobId,
        error: null,
        updatedAt: now,
      })
      .where(and(eq(aiSummaryScheduleRuns.id, id), eq(aiSummaryScheduleRuns.status, 'running')))
      .execute();
  }

  async markRunSkipped(id: string, error: string | undefined, now: number): Promise<void> {
    await this.db
      .update(aiSummaryScheduleRuns)
      .set({
        status: 'skipped',
        error: error?.slice(0, 500) ?? null,
        updatedAt: now,
      })
      .where(and(eq(aiSummaryScheduleRuns.id, id), eq(aiSummaryScheduleRuns.status, 'running')))
      .execute();
  }

  async deferRun(id: string, error: string, nextAttemptAt: number, now: number): Promise<void> {
    await this.db
      .update(aiSummaryScheduleRuns)
      .set({
        status: 'pending',
        error: error.slice(0, 500),
        nextAttemptAt,
        updatedAt: now,
      })
      .where(and(eq(aiSummaryScheduleRuns.id, id), eq(aiSummaryScheduleRuns.status, 'running')))
      .execute();
  }

  async requeueStaleRuns(staleBefore: number, now: number): Promise<number> {
    const rows: { id: string }[] = await this.db
      .update(aiSummaryScheduleRuns)
      .set({
        status: 'pending',
        nextAttemptAt: now,
        updatedAt: now,
        error: 'The previous scheduler attempt was interrupted and has been resumed.',
      })
      .where(
        and(eq(aiSummaryScheduleRuns.status, 'running'), lt(aiSummaryScheduleRuns.updatedAt, staleBefore)),
      )
      .returning({ id: aiSummaryScheduleRuns.id });
    return rows.length;
  }

  /**
   * Returns schedule-owned jobs that were submitted before a Viewer restart
   * but never reached a terminal state. Job-level claims make recovery safe
   * when more than one Viewer observes the same row.
   */
  async listRecoverableSubmittedJobs(
    staleBefore: number,
    limit: number,
  ): Promise<RecoverableAiSummaryScheduleJob[]> {
    const safeLimit: number = Math.max(1, Math.min(Math.floor(limit), 100));
    const rows: { jobId: string; ownerUserId: string }[] = await this.db
      .select({
        jobId: aiAnalysisJobs.id,
        ownerUserId: aiAnalysisJobs.ownerUserId,
      })
      .from(aiSummaryScheduleRuns)
      .innerJoin(aiAnalysisJobs, eq(aiSummaryScheduleRuns.jobId, aiAnalysisJobs.id))
      .where(
        and(
          eq(aiSummaryScheduleRuns.status, 'submitted'),
          or(
            eq(aiAnalysisJobs.status, 'queued'),
            and(eq(aiAnalysisJobs.status, 'running'), lt(aiAnalysisJobs.updatedAt, staleBefore)),
          ),
        ),
      )
      .orderBy(asc(aiSummaryScheduleRuns.updatedAt), asc(aiSummaryScheduleRuns.id))
      .limit(safeLimit);
    const seen = new Set<string>();
    return rows.filter((row): boolean => {
      if (seen.has(row.jobId)) return false;
      seen.add(row.jobId);
      return true;
    });
  }

  async cancelPendingRuns(scheduleId: string, now: number): Promise<void> {
    await this.db
      .update(aiSummaryScheduleRuns)
      .set({
        status: 'cancelled',
        updatedAt: now,
        error: 'The schedule was changed or disabled before this run was submitted.',
      })
      .where(
        and(eq(aiSummaryScheduleRuns.scheduleId, scheduleId), eq(aiSummaryScheduleRuns.status, 'pending')),
      )
      .execute();
  }

  async getRunForOwner(id: string, ownerUserId: string): Promise<AiSummaryScheduleRun | undefined> {
    const rows: {
      run: {
        id: string;
        scheduleId: string;
        runDate: string;
        summaryDate: string;
        status: string;
        jobId: string | null;
        attempts: number;
        nextAttemptAt: number;
        error: string | null;
        createdAt: number;
        updatedAt: number;
      };
    }[] = await this.db
      .select({ run: aiSummaryScheduleRuns })
      .from(aiSummaryScheduleRuns)
      .innerJoin(aiSummarySchedules, eq(aiSummaryScheduleRuns.scheduleId, aiSummarySchedules.id))
      .where(and(eq(aiSummaryScheduleRuns.id, id), eq(aiSummarySchedules.ownerUserId, ownerUserId)))
      .limit(1);
    return rows[0] ? runFromRow(rows[0].run) : undefined;
  }

  async listRunsForOwner(
    scheduleId: string,
    ownerUserId: string,
    limit: number,
  ): Promise<AiSummaryScheduleRun[]> {
    const safeLimit: number = Math.max(1, Math.min(Math.floor(limit), 100));
    const rows: {
      run: {
        id: string;
        scheduleId: string;
        runDate: string;
        summaryDate: string;
        status: string;
        jobId: string | null;
        attempts: number;
        nextAttemptAt: number;
        error: string | null;
        createdAt: number;
        updatedAt: number;
      };
    }[] = await this.db
      .select({ run: aiSummaryScheduleRuns })
      .from(aiSummaryScheduleRuns)
      .innerJoin(aiSummarySchedules, eq(aiSummaryScheduleRuns.scheduleId, aiSummarySchedules.id))
      .where(
        and(
          eq(aiSummaryScheduleRuns.scheduleId, scheduleId),
          eq(aiSummarySchedules.ownerUserId, ownerUserId),
        ),
      )
      .orderBy(
        desc(aiSummaryScheduleRuns.runDate),
        desc(aiSummaryScheduleRuns.createdAt),
        desc(aiSummaryScheduleRuns.id),
      )
      .limit(safeLimit);
    return rows.map(({ run }) => runFromRow(run));
  }
}
