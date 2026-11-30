import { ApiRequestError } from './api-errors.js';
import type { ChatDatabase } from '../../db/index.js';
import type { HistoryJobRecord } from '../../db/types.js';
import type { RealtimeEvent } from '../../types.js';
import type { BackfillJobBody, HistoryJobBody } from '../contracts/history.js';
import { PG_INTEGER_MAX } from '../../utils/pg-integer.js';

export type HistoryAction = 'pause' | 'resume' | 'cancel' | 'retry';

/** Shared lifecycle for browser and Token clients; repositories retain claim fencing. */
export class HistoryJobService {
  constructor(
    private readonly db: ChatDatabase,
    private readonly broadcast: (event: RealtimeEvent) => void,
  ) {}

  async get(id: number, ownerUserId: string): Promise<HistoryJobRecord> {
    if (!Number.isSafeInteger(id) || id < 1 || id > PG_INTEGER_MAX)
      throw new ApiRequestError('HISTORY_JOB_NOT_FOUND', 'History job not found', 404);
    const job: HistoryJobRecord | undefined = await this.db.groups.getHistoryJob(id, ownerUserId);
    if (!job) throw new ApiRequestError('HISTORY_JOB_NOT_FOUND', 'History job not found', 404);
    return job;
  }

  async requireGroup(accountId: string, groupId: string, ownerUserId: string) {
    const group: Awaited<ReturnType<typeof this.db.groups.getGroup>> = await this.db.groups.getGroup(
      accountId,
      groupId,
      ownerUserId,
    );
    if (!group) throw new ApiRequestError('GROUP_NOT_FOUND', 'Group not found', 404);
    return group;
  }

  async active(accountId: string, groupId: string, ownerUserId: string) {
    await this.requireGroup(accountId, groupId, ownerUserId);
    return (await this.db.groups.getActiveHistoryJob(accountId, groupId, ownerUserId)) ?? null;
  }

  async createPages(input: HistoryJobBody, ownerUserId: string) {
    const job: HistoryJobRecord | undefined = await this.db.groups.enqueueHistoryJob(
      input.accountId,
      input.groupId,
      input.count ?? 20,
      input.pages ?? 1,
      ownerUserId,
    );
    return this.created(job);
  }

  async createBackfill(input: BackfillJobBody, ownerUserId: string) {
    const job: HistoryJobRecord | undefined = await this.db.groups.enqueueBackfillJob(
      input.accountId,
      input.groupId,
      {
        requestCount: input.count ?? 20,
        intervalSeconds: input.intervalSeconds ?? 6,
        durationSeconds: (input.durationMinutes ?? 0) * 60,
      },
      ownerUserId,
    );
    return this.created(job);
  }

  async syncProfiles(accountId: string, groupId: string, ownerUserId: string) {
    return this.created(await this.db.groups.requestProfileSyncJob(accountId, groupId, ownerUserId));
  }

  async control(id: number, ownerUserId: string, action: HistoryAction) {
    const current: HistoryJobRecord = await this.get(id, ownerUserId);
    let job: HistoryJobRecord | undefined;
    if (action === 'pause') {
      if (current.status !== 'queued' && current.status !== 'running')
        throw new ApiRequestError('HISTORY_JOB_NOT_PAUSABLE', `Cannot pause a ${current.status} job`, 409);
      job = await this.db.groups.pauseHistoryJob(id, ownerUserId);
    } else if (action === 'resume') {
      if (current.status !== 'paused')
        throw new ApiRequestError('HISTORY_JOB_NOT_RESUMABLE', `Cannot resume a ${current.status} job`, 409);
      job = await this.db.groups.resumeHistoryJob(id, ownerUserId);
    } else if (action === 'retry') {
      if (current.status !== 'failed')
        throw new ApiRequestError('HISTORY_JOB_NOT_RETRYABLE', `Cannot retry a ${current.status} job`, 409);
      const active: HistoryJobRecord | undefined =
        current.jobKind === 'catchup' && current.sessionId !== undefined
          ? await this.db.groups.getActiveCatchupJobForSession(current.sessionId)
          : await this.db.groups.getActiveHistoryJobForKind(
              current.accountId,
              current.groupId,
              current.jobKind,
              ownerUserId,
            );
      if (active)
        throw new ApiRequestError(
          'HISTORY_JOB_ALREADY_ACTIVE',
          `An active replacement job already exists: ${active.id}`,
          409,
        );
      job = await this.db.groups.retryFailedHistoryJob(id, ownerUserId);
      if (!job)
        throw new ApiRequestError(
          'HISTORY_JOB_RETRY_CONFLICT',
          'A replacement job was created concurrently',
          409,
        );
    } else {
      job = await this.db.groups.requestCancelHistoryJob(id, ownerUserId);
    }
    if (!job)
      throw new ApiRequestError(
        'HISTORY_JOB_STATE_CHANGED',
        'History job state changed; refresh and retry',
        409,
      );
    this.publish(job);
    return job;
  }

  private created(job: HistoryJobRecord | undefined): HistoryJobRecord {
    if (!job) throw new ApiRequestError('GROUP_NOT_FOUND', 'Group not found', 404);
    this.publish(job);
    return job;
  }
  private publish(job: HistoryJobRecord): void {
    this.broadcast({
      type: 'history-job-updated',
      id: job.id,
      accountId: job.accountId,
      groupId: job.groupId,
      status: job.status,
      fetchedCount: job.fetchedCount,
      savedCount: job.savedCount,
      exhausted: job.exhausted,
      cursorMid: job.cursorMid,
      error: job.error,
    });
  }
}

/** Explicit external projection: no payload, exception text, worker identity or claim tokens. */
export function presentHistoryJob(job: HistoryJobRecord) {
  return {
    id: job.id,
    accountId: job.accountId,
    groupId: job.groupId,
    status: job.status,
    jobKind: job.jobKind,
    requestCount: job.requestCount,
    requestedPages: job.requestedPages,
    intervalSeconds: job.intervalSeconds,
    durationSeconds: job.durationSeconds,
    fetchedCount: job.fetchedCount,
    savedCount: job.savedCount,
    exhausted: job.exhausted,
    cursorMid: job.cursorMid ?? null,
    targetMid: job.targetMid ?? null,
    nextRunAt: job.nextRunAt,
    attempts: job.attempts,
    pagesDone: job.pagesDone,
    completionReason: job.completionReason ?? null,
    pausedAt: job.pausedAt ?? null,
    retryOfJobId: job.retryOfJobId ?? null,
    createdAt: job.createdAt,
    startedAt: job.startedAt ?? null,
    finishedAt: job.finishedAt ?? null,
    updatedAt: job.updatedAt,
    errorCode:
      job.completionReason === 'source-exhausted'
        ? 'HISTORY_SOURCE_EXHAUSTED'
        : job.status === 'failed'
          ? 'HISTORY_JOB_FAILED'
          : null,
  };
}
