import type { HistoryJobRecord } from '../../db/types.js';
import type { HistoryJobFence } from '../../db/repo/groups.js';
import type { Logger } from '../../logger.js';
import { errorSummaryLogFields, formatErrorSummary, summarizeError } from '../../utils/error-summary.js';
import { isRecord } from '../../utils/helpers.js';
import type { ChatDatabase } from '../../db/index.js';
import type { EventPublisher } from '../../event-bus.js';
import type { AccountSessionGovernor } from './governor.js';
import {
  HISTORY_JOB_LEASE_SECONDS,
  HISTORY_JOB_MAX_ATTEMPTS,
  SESSION_FAILURE_COOLDOWN_SECONDS,
  historyJobRetryDelaySeconds,
  isSessionFailure,
  publishHistoryJobUpdate,
} from './history-job.js';
import type { ResolvedGroup } from './types.js';
import type { WorkTiming } from './work-timing.js';

const DEFAULT_PROFILE_SYNC_INTERVAL_SECONDS: number = 24 * 60 * 60;

/** How soon a resumable profile-sync continues its next batch (well under the lease TTL). */
const PROFILE_SYNC_BATCH_DELAY_SECONDS: number = Number(process.env.PROFILE_SYNC_BATCH_DELAY_SEC || 3);

/** Phases of a resumable profile-sync job (defect 4: bounded, cancelable quanta). */
export type ProfileSyncPhase = 'members' | 'scrape';
export interface ProfileSyncProgress {
  phase: ProfileSyncPhase;
  uids: string[];
  index: number;
}
export interface ProfileSyncBatchOutcome {
  /** True when the whole group is synced; the job then completes + re-queues periodically. */
  done: boolean;
  /** Persisted so the next quantum resumes exactly where this one stopped. */
  next?: ProfileSyncProgress;
  /** The handler observed an operator cancellation and stopped between users. */
  canceled?: boolean;
}
export interface ProfileSyncBatchControls {
  /** Hard upper bound for the browser quantum; always shorter than the job lease. */
  deadlineMs: number;
  /** Allows the scraper to stop between users when the job becomes canceling. */
  shouldCancel: () => Promise<boolean>;
  /** Reports completed prefix progress if a mid-batch retryable error aborts the quantum. */
  onPartialProgress?: (next: ProfileSyncProgress) => void;
  /** Optional reusable weibo.com page provider to avoid reloading weibo.com on every batch. */
  acquireWeiboPage?: () => Promise<import('playwright').Page>;
  releaseWeiboPage?: (broken: boolean) => Promise<void>;
}
export type ProfileSyncHandler = (
  group: ResolvedGroup,
  batch: ProfileSyncProgress,
  controls: ProfileSyncBatchControls,
) => Promise<ProfileSyncBatchOutcome>;

export interface ProfileSyncContext {
  db: Pick<ChatDatabase, 'groups'>;
  publisher: EventPublisher;
  governor?: AccountSessionGovernor;
  profileSync?: ProfileSyncHandler;
  profileSyncIntervalSeconds?: number;
}

function readProfileSyncProgress(payloadJson: unknown): ProfileSyncProgress {
  const payload: Record<string, unknown> = isRecord(payloadJson) ? payloadJson : {};
  const phase: ProfileSyncPhase = payload.phase === 'scrape' ? 'scrape' : 'members';
  const uids: string[] = Array.isArray(payload.uids)
    ? payload.uids.filter((u): u is string => typeof u === 'string')
    : [];
  const index: number =
    typeof payload.index === 'number' && Number.isFinite(payload.index)
      ? Math.max(0, Math.floor(payload.index))
      : 0;
  return { phase, uids, index };
}

export async function runProfileSyncQuantum(
  ctx: ProfileSyncContext,
  job: HistoryJobRecord,
  group: ResolvedGroup,
  fence: HistoryJobFence,
  jobLog: Logger,
  timing: WorkTiming,
): Promise<void> {
  const { db, publisher }: ProfileSyncContext = ctx;
  const profileSyncIntervalSeconds: number = Math.max(
    1,
    ctx.profileSyncIntervalSeconds ?? job.intervalSeconds ?? DEFAULT_PROFILE_SYNC_INTERVAL_SECONDS,
  );
  const requeuePeriodic = async (): Promise<void> => {
    const next: HistoryJobRecord = await db.groups.enqueueProfileSyncJob(group.accountId, job.groupId, {
      intervalSeconds: profileSyncIntervalSeconds,
      nextRunDelaySeconds: profileSyncIntervalSeconds,
    });
    await publishHistoryJobUpdate(publisher, next);
    jobLog.info({ nextRunAt: next.nextRunAt }, 'profile-sync periodic successor queued');
  };
  let partialProgress: ProfileSyncProgress | undefined;
  try {
    if (!ctx.profileSync) throw new Error('profile-sync job has no profileSync handler');
    // One BOUNDED batch per quantum: `members` syncs the roster once, `scrape`
    // handles a small fixed batch of profiles. Progress persists in payload_json
    // so a crash/reclaim resumes in the profile list instead of restarting (defect 4).
    const progress: ProfileSyncProgress = readProfileSyncProgress(job.payloadJson);
    Object.assign(timing.fields, {
      profilePhase: progress.phase,
      profileIndex: progress.index,
      profileTotal: progress.uids.length,
    });
    const profileSync: ProfileSyncHandler = ctx.profileSync;
    const outcome: ProfileSyncBatchOutcome = await timing.measure('profileSync', () =>
      profileSync(group, progress, {
        // Leave a safety margin for persisting/releasing after the browser work.
        // This remains correct when HISTORY_JOB_LEASE_SEC is configured below
        // the default 120 seconds.
        deadlineMs: Math.max(250, Math.floor(HISTORY_JOB_LEASE_SECONDS * 1_000 * 0.8)),
        shouldCancel: async () => (await db.groups.getHistoryJobStatus(job.id)) === 'canceling',
        onPartialProgress: (next) => {
          partialProgress = next;
        },
      }),
    );
    const cancellationRequested: boolean =
      outcome.canceled || (await db.groups.getHistoryJobStatus(job.id)) === 'canceling';
    Object.assign(timing.fields, { profileNextIndex: outcome.next?.index, profileDone: outcome.done });
    if (cancellationRequested) {
      const stopped: HistoryJobRecord | undefined = await db.groups.markHistoryJobCanceled(
        job.id,
        {
          fetchedCount: job.fetchedCount,
          savedCount: job.savedCount,
          cursorMid: job.cursorMid,
        },
        fence,
      );
      if (stopped) await publishHistoryJobUpdate(publisher, stopped);
      else jobLog.warn('profile-sync cancellation lost its lease; another worker owns the job');
    } else if (outcome.done) {
      const completed: HistoryJobRecord | undefined = await db.groups.completeHistoryJob(
        job.id,
        {
          fetchedCount: job.fetchedCount,
          savedCount: job.savedCount,
          exhausted: false,
          cursorMid: job.cursorMid,
          pagesDone: job.pagesDone + 1,
          completionReason: 'page-limit',
        },
        fence,
      );
      if (completed) {
        await publishHistoryJobUpdate(publisher, completed);
        await requeuePeriodic();
      } else {
        jobLog.warn('profile-sync completion lost its lease; another worker owns the job');
      }
    } else if (outcome.next) {
      const basePayload: Record<string, unknown> = isRecord(job.payloadJson) ? job.payloadJson : {};
      const released: boolean = await db.groups.releaseHistoryJob(job.id, fence, {
        nextRunAt: 0,
        nextRunDelaySeconds: PROFILE_SYNC_BATCH_DELAY_SECONDS,
        pagesDone: job.pagesDone + 1,
        attempts: 0,
        payloadJson: { ...basePayload, intervalSeconds: profileSyncIntervalSeconds, ...outcome.next },
      });
      if (released) {
        const updated: HistoryJobRecord | undefined = await db.groups.getHistoryJob(job.id);
        if (updated) await publishHistoryJobUpdate(publisher, updated);
        jobLog.info(
          { phase: outcome.next.phase, index: outcome.next.index, total: outcome.next.uids.length },
          'profile-sync batch persisted; continuing',
        );
      } else {
        jobLog.warn('profile-sync batch release lost its lease; another worker owns the job');
      }
    } else {
      throw new Error('profile-sync handler returned neither done nor resumable progress');
    }
  } catch (error: unknown) {
    const summary: ReturnType<typeof summarizeError> = summarizeError(error);
    const errorText: string = formatErrorSummary('profile-sync failed', summary);
    const basePayload: Record<string, unknown> = isRecord(job.payloadJson) ? job.payloadJson : {};
    const partialPayload:
      | { phase: ProfileSyncPhase; uids: string[]; index: number; intervalSeconds: number }
      | undefined = partialProgress
      ? { ...basePayload, intervalSeconds: profileSyncIntervalSeconds, ...partialProgress }
      : undefined;
    if (isSessionFailure(error)) {
      const cooldownSeconds: number = Math.max(
        1,
        ctx.governor
          ? Math.ceil(ctx.governor.sessionFailureDelayMs(SESSION_FAILURE_COOLDOWN_SECONDS * 1000) / 1000)
          : SESSION_FAILURE_COOLDOWN_SECONDS,
      );
      await db.groups.releaseHistoryJob(job.id, fence, {
        nextRunAt: 0,
        nextRunDelaySeconds: cooldownSeconds,
        attempts: job.attempts,
        ...(partialPayload ? { payloadJson: partialPayload } : {}),
      });
      jobLog.warn({ code: error.code, cooldownSeconds }, 'profile-sync paused for account session failure');
      return;
    }
    const attempts: number = job.attempts + 1;
    if (attempts >= HISTORY_JOB_MAX_ATTEMPTS) {
      const failed: HistoryJobRecord | undefined = await db.groups.failHistoryJob(
        job.id,
        errorText,
        { attempts },
        fence,
      );
      if (failed) {
        await publishHistoryJobUpdate(publisher, failed);
        await requeuePeriodic();
        jobLog.warn(
          { ...errorSummaryLogFields(summary), attempts },
          'profile-sync job failed permanently; next periodic sync queued',
        );
      } else {
        jobLog.warn('profile-sync failure terminal update lost its lease; another worker owns the job');
      }
    } else {
      await db.groups.releaseHistoryJob(job.id, fence, {
        nextRunAt: 0,
        nextRunDelaySeconds: historyJobRetryDelaySeconds(attempts),
        attempts,
        ...(partialPayload ? { payloadJson: partialPayload } : {}),
      });
    }
  }
}
