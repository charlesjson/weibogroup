import { performance } from 'node:perf_hooks';
import { WorkTiming } from './work-timing.js';
import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import type { HistoryJobRecord } from '../../db/types.js';
import type { Logger } from '../../logger.js';
import type { WeiboGateway } from '../../weibo/gateway.js';
import { WeiboApiError } from '../../weibo/api.js';
import { fetchHistoryPage } from '../../weibo/history-walk.js';
import { expBackoffMs } from '../../utils/backoff.js';
import { compareMessageId } from '../../utils/message-id.js';
import type { EventPublisher } from '../../event-bus.js';
import type { FidWorkQueue } from './fid-queue.js';
import type { AccountSessionGovernor } from './governor.js';
import { persistMessagesAtomically, publishLatestUpdate, type IngestSource } from './messages.js';
import type { ResolvedGroup, RuntimeAccount } from './types.js';
import type { HistoryJobFence } from '../../db/repo/groups.js';
import { isRecord } from '../../utils/helpers.js';
import {
  errorSummaryLogFields,
  formatErrorSummary,
  summarizeError,
} from '../../utils/error-summary.js';
import { clampQueryMessagesCount } from '../../weibo/urls.js';

/** How long one claimed page may take before another worker may reclaim the job. */
const HISTORY_JOB_LEASE_SECONDS = Number(process.env.HISTORY_JOB_LEASE_SEC || 120);
/** Transient errors are retried with backoff; only this many consecutive failures kill a job. */
const HISTORY_JOB_MAX_ATTEMPTS = Number(process.env.HISTORY_JOB_MAX_ATTEMPTS || 5);
/** Phase-1 account-class failures pause the job without burning attempts until the governor owns cooldowns. */
const SESSION_FAILURE_COOLDOWN_SECONDS = Number(process.env.WEIBO_SESSION_FAILURE_COOLDOWN_SEC || 300);

/** Capability the history pipeline actually needs from the database. */
type HistoryDb = Pick<ChatDatabase, 'groups' | 'messages' | 'alerts' | 'withTransaction'>;

const DEFAULT_PROFILE_SYNC_INTERVAL_SECONDS = 24 * 60 * 60;

/** How soon a resumable profile-sync continues its next batch (well under the lease TTL). */
const PROFILE_SYNC_BATCH_DELAY_SECONDS = Number(process.env.PROFILE_SYNC_BATCH_DELAY_SEC || 3);

/** Longest a starved open gap waits before the reconciler requeues it again. */
export const GAP_REQUEUE_MAX_DELAY_SECONDS = 6 * 60 * 60;
/** First requeue delay for a freshly-terminated catch-up; doubles per prior terminal job. */
const GAP_REQUEUE_BASE_DELAY_SECONDS = 30;

/**
 * Legitimate history schedules may sit several hours in the future. Clock-skew
 * repair and due-job claiming must share a horizon larger than every legitimate
 * delay, otherwise the reconciler's exponential backoff is mistaken for a bad
 * host clock and collapsed back to "run now".
 */
export function historyFutureScheduleGraceSeconds(): number {
  return Math.max(
    3600,
    GAP_REQUEUE_MAX_DELAY_SECONDS + 60,
    SESSION_FAILURE_COOLDOWN_SECONDS + 3600,
  );
}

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
}
export type ProfileSyncHandler = (
  group: ResolvedGroup,
  batch: ProfileSyncProgress,
  controls: ProfileSyncBatchControls,
) => Promise<ProfileSyncBatchOutcome>;

function readProfileSyncProgress(payloadJson: unknown): ProfileSyncProgress {
  const payload = isRecord(payloadJson) ? payloadJson : {};
  const phase: ProfileSyncPhase = payload.phase === 'scrape' ? 'scrape' : 'members';
  const uids = Array.isArray(payload.uids) ? payload.uids.filter((u): u is string => typeof u === 'string') : [];
  const index = typeof payload.index === 'number' && Number.isFinite(payload.index)
    ? Math.max(0, Math.floor(payload.index))
    : 0;
  return { phase, uids, index };
}

export function shouldStopCatchupAt(oldestMid: string, targetMid: string | undefined): boolean {
  return Boolean(targetMid && compareMessageId(oldestMid, targetMid) <= 0);
}

export function historyJobDeadlineMs(startedAt: number | undefined, durationSeconds: number): number | undefined {
  if (!startedAt || durationSeconds <= 0) return undefined;
  return (startedAt + durationSeconds) * 1000;
}

/** Retry backoff for a failed page: 10s, 20s, 40s, 80s… capped at 5 minutes. */
export function historyJobRetryDelaySeconds(attempts: number): number {
  return Math.floor(expBackoffMs(10_000, attempts, 300_000) / 1000);
}

export async function initSessionAndQueueGapFills(
  db: HistoryDb,
  gateway: WeiboGateway,
  config: AppConfig,
  publisher: EventPublisher,
  group: ResolvedGroup,
  fidQueue: FidWorkQueue,
  log: Logger,
  governor?: AccountSessionGovernor,
  options: {
    ingestSource?: IngestSource;
    publishSource?: string;
  } = {},
): Promise<void> {
  const result = await gateway.queryMessages(group.id, '0', config.queryCount);
  const messages = result.messages || [];
  if (!messages.length) return;

  // Save the first page and its crawl-session boundary atomically. A crash must
  // never leave persisted startup messages without the session used for gap detection.
  let sessionId: number | undefined;
  const p = await persistMessagesAtomically(
    db,
    group,
    messages,
    fidQueue,
    options.ingestSource ?? 'startup',
    async (tx, persisted) => {
      if (!persisted.newestMid || !persisted.oldestMid) return;
      const session = await tx.groups.createSession(
        group.accountId,
        group.id,
        persisted.newestMid,
        persisted.oldestMid,
      );
      sessionId = session.id;
    },
  );
  governor?.recordPagePersisted(p.saved);
  if (p.saved > 0) await publishLatestUpdate(publisher, group, p, options.publishSource ?? 'startup');

  if (!p.newestMid || !p.oldestMid || sessionId == null) return;

  // Record this startup as a new session row: A = newest now, B = oldest in first page.
  // B will decrease toward A of the previous session as the catch-up job runs.
  log.info({ sessionId, newest: p.newestMid, oldest: p.oldestMid }, 'session created');

  // Detect gaps between every pair of adjacent sessions and queue fill jobs.
  const gaps = await db.groups.findGaps(group.accountId, group.id);
  for (const gap of gaps) {
    const existing = await db.groups.getActiveCatchupJobForSession(gap.sessionId);
    if (existing) {
      log.info({ sessionId: gap.sessionId, jobId: existing.id }, 'catch-up already active');
      continue;
    }
    const job = await db.groups.enqueueCatchupJob({
      accountId: group.accountId,
      groupId: group.id,
      cursorMid: gap.cursorMid,
      targetMid: gap.targetMid,
      sessionId: gap.sessionId,
      requestCount: config.queryCount,
    });
    log.info({ sessionId: gap.sessionId, target: gap.targetMid, cursor: gap.cursorMid, jobId: job.id }, 'catch-up job queued');
  }
}

/**
 * Sweep jobs whose duration budget elapsed while they were paused (breaker open,
 * dead worker) so they can never linger in `running` past their deadline. Runs
 * from the independent watchdog, which fires regardless of breaker state. Returns
 * the finalized jobs (already persisted + published).
 */
export async function sweepDurationExpiredJobs(
  db: Pick<ChatDatabase, 'groups'>,
  publisher: EventPublisher,
  accountId: string,
  now?: number,
): Promise<HistoryJobRecord[]> {
  const expired = await db.groups.expireOverdueDurationJobs(accountId, now);
  for (const job of expired) {
    await publishHistoryJobUpdate(publisher, job);
  }
  return expired;
}

/** Repair active jobs stamped under a wrong host clock; publishes each repaired job. */
export async function sweepClockSkewedJobs(
  db: Pick<ChatDatabase, 'groups'>,
  publisher: EventPublisher,
  accountId: string,
  now?: number,
): Promise<HistoryJobRecord[]> {
  const repaired = await db.groups.reconcileClockSkewedHistoryJobs(
    accountId,
    now,
    historyFutureScheduleGraceSeconds(),
  );
  for (const job of repaired) {
    await publishHistoryJobUpdate(publisher, job);
  }
  return repaired;
}

/**
 * Continuous gap→job invariant (defect 3 & 5): every open gap (a non-first crawl
 * session with `gap_filled_at IS NULL`) that has no active catch-up job gets one
 * requeued. This is what makes a gap heal automatically after a catch-up
 * exhausted its upstream, failed, was canceled, or was never re-enqueued — the
 * account loop no longer needs to re-run gap discovery for recovery.
 *
 * Requeues back off by the number of prior terminal catch-up jobs for the same
 * session (capped at 6 h), so a permanently-unavailable upstream gap retries
 * forever but cheaply instead of hammering a dead endpoint. Runs from the
 * breaker-independent watchdog, so acquisition work can never starve it.
 */
export async function reconcileOpenGapCatchups(
  db: Pick<ChatDatabase, 'groups'>,
  publisher: EventPublisher,
  accountId: string,
  requestCount: number,
  log: Logger,
): Promise<HistoryJobRecord[]> {
  const groups = await db.groups.listGroupsWithOpenGaps(accountId);
  const queued: HistoryJobRecord[] = [];
  for (const { groupId } of groups) {
    const gaps = await db.groups.findGaps(accountId, groupId);
    for (const gap of gaps) {
      const active = await db.groups.getActiveCatchupJobForSession(gap.sessionId);
      if (active) continue;
      const priorTerminal = await db.groups.countTerminalCatchupJobsForSession(gap.sessionId);
      const delaySeconds = Math.min(
        GAP_REQUEUE_MAX_DELAY_SECONDS,
        GAP_REQUEUE_BASE_DELAY_SECONDS * 2 ** Math.min(Math.max(0, priorTerminal - 1), 20),
      );
      const job = await db.groups.enqueueCatchupJob({
        accountId,
        groupId,
        cursorMid: gap.cursorMid,
        targetMid: gap.targetMid,
        sessionId: gap.sessionId,
        requestCount,
        nextRunDelaySeconds: priorTerminal > 0 ? delaySeconds : 0,
      });
      await publishHistoryJobUpdate(publisher, job);
      queued.push(job);
      log.warn(
        { groupId, sessionId: gap.sessionId, target: gap.targetMid, cursor: gap.cursorMid, priorTerminal, delaySeconds, jobId: job.id },
        'open gap had no active catch-up job; requeued by reconciler',
      );
    }
  }
  return queued;
}

async function publishHistoryJobUpdate(publisher: EventPublisher, job: HistoryJobRecord): Promise<void> {
  await publisher.publishHistoryJobUpdated({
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

/**
 * Everything one history quantum needs. Passed as a single context object (built
 * once per account worker) instead of positional-parameter fan-out.
 */
export interface HistoryQuantumContext {
  db: HistoryDb;
  gateway: WeiboGateway;
  publisher: EventPublisher;
  account: RuntimeAccount;
  fidQueue: FidWorkQueue;
  /** Stable worker identity for job leases, e.g. `host#pid`. */
  owner: string;
  log: Logger;
  governor?: AccountSessionGovernor;
  catchupIntervalMsRange?: readonly [number, number];
  /** Resumable, batched profile sync — one bounded batch per quantum (defect 4). */
  profileSync?: ProfileSyncHandler;
  profileSyncIntervalSeconds?: number;
  onlyCanceling?: boolean;
}

export type HistoryQuantumResult = 'processed' | 'idle';

function ingestSourceForJob(jobKind: string): IngestSource {
  if (jobKind === 'initial-backfill') return 'startup';
  if (jobKind === 'backfill') return 'backfill';
  if (jobKind === 'catchup') return 'catchup';
  return 'manual-history';
}

function isBackfillLike(jobKind: string): boolean {
  return jobKind === 'backfill' || jobKind === 'initial-backfill';
}

function isSessionFailure(error: unknown): error is WeiboApiError {
  return error instanceof WeiboApiError && (error.code === 'auth' || error.code === 'risk-control');
}

function catchupDelaySeconds(range: readonly [number, number] | undefined): number {
  const [minMs, maxMs] = range ?? [3000, 8000];
  const lo = Math.max(0, Math.min(minMs, maxMs));
  const hi = Math.max(lo, maxMs);
  const delayMs = lo === hi ? lo : lo + Math.random() * (hi - lo);
  return Math.max(1, Math.ceil(delayMs / 1000));
}

/**
 * Process at most ONE page of ONE due history job, then return control to the
 * account loop (single-page quantum). Pacing lives in the queue: the job is
 * released with a `next_run_at` and re-claimed when due, so a multi-day backfill
 * can never monopolize the account's page or starve heartbeats/polling — the
 * durable replacement for the P0-2 maintenance-callback interleaving.
 *
 * Crash safety: the claim holds a lease; if the process dies mid-page the lease
 * expires and any worker re-claims from the persisted cursor. Transient Weibo
 * errors back off and retry up to HISTORY_JOB_MAX_ATTEMPTS before the job fails.
 */
export async function runHistoryJobQuantum(ctx: HistoryQuantumContext): Promise<HistoryQuantumResult> {
  const { db, account, owner } = ctx;
  const acquisitionPaused = ctx.governor?.shouldPauseBackgroundWork() ?? false;
  const futureReclaimGraceSeconds = historyFutureScheduleGraceSeconds();
  const claimStarted = performance.now();
  const claimTiming = new WorkTiming(ctx.log.child({ accountId: account.id, workKind: 'claim' }));
  let job: HistoryJobRecord | undefined;
  try {
    job = await claimTiming.measure('claim', () => db.groups.claimDueHistoryJob(
      account.id,
      owner,
      HISTORY_JOB_LEASE_SECONDS,
      futureReclaimGraceSeconds,
      acquisitionPaused || ctx.onlyCanceling === true,
    ));
  } finally {
    claimTiming.finish('returned', 5000);
  }
  if (!job) return 'idle';

  const jobLog = ctx.log.child({ accountId: account.id, groupId: job.groupId,
    jobId: job.id, jobKind: job.jobKind, claimGeneration: job.claimGeneration });
  const timing = new WorkTiming(jobLog);
  Object.assign(timing.fields, {
    claimMs: Math.round(performance.now() - claimStarted),
    // Both timestamps come from PostgreSQL, so host clock skew cannot inflate this.
    scheduledAt: job.nextRunAt,
    queueWaitMs: Math.max(0, job.updatedAt - (job.nextRunAt || job.createdAt)) * 1000,
    page: job.pagesDone + 1,
  });
  jobLog.info(timing.fields, 'collector quantum started');
  let outcome = 'returned';
  try {
    return await runClaimedHistoryJobQuantum(ctx, job, jobLog, timing);
  } catch (error) {
    outcome = 'threw';
    throw error;
  } finally {
    timing.finish(outcome);
  }
}

async function runClaimedHistoryJobQuantum(
  ctx: HistoryQuantumContext, job: HistoryJobRecord, jobLog: Logger, timing: WorkTiming,
): Promise<HistoryQuantumResult> {
  const { db, gateway, publisher, account, fidQueue, owner } = ctx;

  // Lease-fencing credential for this quantum's terminal transitions: if our lease
  // expires mid-page and another worker re-claims (bumping the generation), our
  // complete/fail/cancel is rejected instead of clobbering their state (defect 2).
  const fence: HistoryJobFence = { owner, claimGeneration: job.claimGeneration };

  // The operator's "stop" button flipped this job to `canceling`; the claim gives
  // it top priority so the stop is sealed before any new page work starts.
  if (job.status === 'canceling') {
    const stopped = await db.groups.markHistoryJobCanceled(job.id, {
      fetchedCount: job.fetchedCount,
      savedCount: job.savedCount,
      cursorMid: job.cursorMid,
    }, fence);
    if (stopped) {
      await publishHistoryJobUpdate(publisher, stopped);
      jobLog.info({ fetched: stopped.fetchedCount, saved: stopped.savedCount }, 'history job canceled by operator');
    } else {
      jobLog.warn('cancel seal lost its lease; another worker owns the job');
    }
    return 'processed';
  }

  const groupRow = await timing.measure('groupRead', () => db.groups.getGroup(account.id, job.groupId));
  const group: ResolvedGroup = {
    accountId: account.id,
    id: job.groupId,
    name: groupRow?.name ?? job.groupId,
  };

  if (job.jobKind === 'profile-sync') {
    const profileSyncIntervalSeconds = Math.max(1, ctx.profileSyncIntervalSeconds ?? job.intervalSeconds ?? DEFAULT_PROFILE_SYNC_INTERVAL_SECONDS);
    const requeuePeriodic = async (): Promise<void> => {
      const next = await db.groups.enqueueProfileSyncJob(account.id, job.groupId, {
        intervalSeconds: profileSyncIntervalSeconds,
        nextRunDelaySeconds: profileSyncIntervalSeconds,
      });
      await publishHistoryJobUpdate(publisher, next);
      jobLog.info({ nextRunAt: next.nextRunAt }, 'profile-sync periodic successor queued');
    };
    try {
      if (!ctx.profileSync) throw new Error('profile-sync job has no profileSync handler');
      // One BOUNDED batch per quantum: `members` syncs the roster once, `scrape`
      // handles a small fixed batch of profiles. Progress persists in payload_json
      // so a crash/reclaim resumes in the profile list instead of restarting (defect 4).
      const progress = readProfileSyncProgress(job.payloadJson);
      Object.assign(timing.fields, { profilePhase: progress.phase, profileIndex: progress.index, profileTotal: progress.uids.length });
      const profileSync = ctx.profileSync;
      const outcome = await timing.measure('profileSync', () => profileSync(group, progress, {
        // Leave a safety margin for persisting/releasing after the browser work.
        // This remains correct when HISTORY_JOB_LEASE_SEC is configured below
        // the default 120 seconds.
        deadlineMs: Math.max(250, Math.floor(HISTORY_JOB_LEASE_SECONDS * 1_000 * 0.8)),
        shouldCancel: async () => await db.groups.getHistoryJobStatus(job.id) === 'canceling',
      }));
      const cancellationRequested = outcome.canceled
        || await db.groups.getHistoryJobStatus(job.id) === 'canceling';
      Object.assign(timing.fields, { profileNextIndex: outcome.next?.index, profileDone: outcome.done });
      if (cancellationRequested) {
        const stopped = await db.groups.markHistoryJobCanceled(job.id, {
          fetchedCount: job.fetchedCount,
          savedCount: job.savedCount,
          cursorMid: job.cursorMid,
        }, fence);
        if (stopped) await publishHistoryJobUpdate(publisher, stopped);
        else jobLog.warn('profile-sync cancellation lost its lease; another worker owns the job');
      } else if (outcome.done) {
        const completed = await db.groups.completeHistoryJob(job.id, {
          fetchedCount: job.fetchedCount,
          savedCount: job.savedCount,
          exhausted: false,
          cursorMid: job.cursorMid,
          pagesDone: job.pagesDone + 1,
          completionReason: 'page-limit',
        }, fence);
        if (completed) {
          await publishHistoryJobUpdate(publisher, completed);
          await requeuePeriodic();
        } else {
          jobLog.warn('profile-sync completion lost its lease; another worker owns the job');
        }
      } else if (outcome.next) {
        const basePayload = isRecord(job.payloadJson) ? job.payloadJson : {};
        const released = await db.groups.releaseHistoryJob(job.id, fence, {
          nextRunAt: 0,
          nextRunDelaySeconds: PROFILE_SYNC_BATCH_DELAY_SECONDS,
          pagesDone: job.pagesDone + 1,
          attempts: 0,
          payloadJson: { ...basePayload, intervalSeconds: profileSyncIntervalSeconds, ...outcome.next },
        });
        if (released) {
          const updated = await db.groups.getHistoryJob(job.id);
          if (updated) await publishHistoryJobUpdate(publisher, updated);
          jobLog.info({ phase: outcome.next.phase, index: outcome.next.index, total: outcome.next.uids.length }, 'profile-sync batch persisted; continuing');
        } else {
          jobLog.warn('profile-sync batch release lost its lease; another worker owns the job');
        }
      } else {
        throw new Error('profile-sync handler returned neither done nor resumable progress');
      }
    } catch (error) {
      const summary = summarizeError(error);
      const errorText = formatErrorSummary('profile-sync failed', summary);
      if (isSessionFailure(error)) {
        const cooldownSeconds = Math.max(
          1,
          ctx.governor
            ? Math.ceil(ctx.governor.sessionFailureDelayMs(SESSION_FAILURE_COOLDOWN_SECONDS * 1000) / 1000)
            : SESSION_FAILURE_COOLDOWN_SECONDS,
        );
        await db.groups.releaseHistoryJob(job.id, fence, {
          nextRunAt: 0,
          nextRunDelaySeconds: cooldownSeconds,
          attempts: job.attempts,
        });
        jobLog.warn({ code: error.code, cooldownSeconds }, 'profile-sync paused for account session failure');
        return 'processed';
      }
      const attempts = job.attempts + 1;
      if (attempts >= HISTORY_JOB_MAX_ATTEMPTS) {
        const failed = await db.groups.failHistoryJob(job.id, errorText, { attempts }, fence);
        if (failed) await publishHistoryJobUpdate(publisher, failed);
        await requeuePeriodic();
        jobLog.warn({ ...errorSummaryLogFields(summary), attempts }, 'profile-sync job failed permanently; next periodic sync queued');
      } else {
        await db.groups.releaseHistoryJob(job.id, fence, {
          nextRunAt: 0,
          nextRunDelaySeconds: historyJobRetryDelaySeconds(attempts),
          attempts,
        });
      }
    }
    return 'processed';
  }

  const finish = async (patch: {
    fetchedCount: number; savedCount: number; exhausted: boolean; cursorMid?: string;
    pagesDone: number; completionReason: NonNullable<HistoryJobRecord['completionReason']>;
    lastMessageTime?: number;
  }): Promise<void> => timing.measure('complete', async () => {
    timing.fields.completionReason = patch.completionReason;
    const completed = await db.withTransaction(async (tx) => {
      const applied = await tx.groups.completeHistoryJob(job.id, patch, fence);
      if (applied && patch.completionReason === 'target-reached' && job.sessionId != null) {
        // Keep the fenced terminal transition and gap seal in one commit. Without
        // this transaction, a crash or reconciler pass between the two writes can
        // leave a green target-reached job beside an open/requeued gap.
        await tx.groups.sealGap(job.sessionId);
      }
      return applied;
    });
    if (!completed) {
      // Fence lost: our lease expired mid-page and another worker re-claimed. It
      // now owns the job and will drive it to completion — we must NOT seal the
      // gap or announce success on its behalf (defect 2).
      jobLog.warn({ reason: patch.completionReason }, 'history job terminal update lost its lease; skipping seal/publish');
      return;
    }
    if (patch.completionReason === 'target-reached' && job.sessionId != null) {
      jobLog.info({ sessionId: job.sessionId, target: job.targetMid }, 'gap sealed');
    }
    if (patch.savedCount > 0) {
      await publisher.publishGroupUpdated({
        type: 'group-updated',
        accountId: group.accountId,
        groupId: group.id,
        newestMessageId: await db.messages.newestMessageId(group.accountId, group.id),
        lastMessageTime: patch.lastMessageTime,
        source: job.jobKind === 'catchup' ? 'catchup-job' : 'history-job',
      });
    }
    await publishHistoryJobUpdate(publisher, completed);
    jobLog.info(
      { fetched: completed.fetchedCount, saved: completed.savedCount, reason: patch.completionReason },
      'history job finished',
    );
  });

  // A catch-up that hit an empty page or a non-advancing cursor BEFORE reaching its
  // target has NOT filled its gap. Treating that as `succeeded/exhausted` is the
  // false-success bug (defect 3): the job goes green while the gap stays open and
  // nothing requeues it. Instead retry with backoff, and only after max attempts
  // terminate as `failed/source-exhausted` — cursor + gap preserved — so the
  // continuous reconciler owns getting it filled.
  const catchupStall = async (progress: {
    fetchedCount: number; savedCount: number; pagesDone: number; cursorMid: string;
  }): Promise<void> => {
    const attempts = job.attempts + 1;
    if (attempts >= HISTORY_JOB_MAX_ATTEMPTS) {
      const failed = await db.groups.failHistoryJob(
        job.id,
        'catch-up could not reach target: upstream returned no further history',
        {
          completionReason: 'source-exhausted',
          cursorMid: progress.cursorMid,
          fetchedCount: progress.fetchedCount,
          savedCount: progress.savedCount,
          pagesDone: progress.pagesDone,
          attempts,
        },
        fence,
      );
      if (failed) {
        await publishHistoryJobUpdate(publisher, failed);
        jobLog.warn(
          { sessionId: job.sessionId, target: job.targetMid, cursor: progress.cursorMid, attempts },
          'catch-up source-exhausted; gap left OPEN for reconciler requeue',
        );
      } else {
        jobLog.warn('catch-up source-exhausted terminal update lost its lease; another worker owns the job');
      }
      return;
    }
    const delaySeconds = historyJobRetryDelaySeconds(attempts);
    const released = await db.groups.releaseHistoryJob(job.id, fence, {
      nextRunAt: 0, nextRunDelaySeconds: delaySeconds,
      fetchedCount: progress.fetchedCount, savedCount: progress.savedCount,
      pagesDone: progress.pagesDone, attempts, cursorMid: progress.cursorMid,
    });
    if (released) {
      jobLog.info({ attempts, retryInSeconds: delaySeconds }, 'catch-up empty/stalled before target; will retry');
      const updated = await db.groups.getHistoryJob(job.id);
      if (updated) await publishHistoryJobUpdate(publisher, updated);
    } else {
      jobLog.warn('catch-up stall release lost its lease; another worker owns the job');
    }
  };

  // A configured duration expires the job even if pages remain.
  const deadlineMs = historyJobDeadlineMs(job.startedAt, job.durationSeconds);
  if (deadlineMs !== undefined && await db.groups.currentEpoch() * 1000 >= deadlineMs) {
    if (job.jobKind === 'catchup') {
      const failed = await db.groups.failHistoryJob(
        job.id,
        'catch-up duration budget elapsed before target was reached',
        {
          completionReason: 'duration',
          cursorMid: job.cursorMid,
          fetchedCount: job.fetchedCount,
          savedCount: job.savedCount,
          pagesDone: job.pagesDone,
        },
        fence,
      );
      if (failed) await publishHistoryJobUpdate(publisher, failed);
    } else {
      await finish({
        fetchedCount: job.fetchedCount, savedCount: job.savedCount, exhausted: false,
        cursorMid: job.cursorMid, pagesDone: job.pagesDone, completionReason: 'duration',
      });
    }
    return 'processed';
  }

  // First quantum for this job → announce it as running.
  if (job.pagesDone === 0 && job.fetchedCount === 0) {
    await publishHistoryJobUpdate(publisher, { ...job, status: 'running' });
    jobLog.info({ cursor: job.cursorMid }, 'history job started');
  }

  // Resolve the page cursor. Backfills clamp to the true oldest stored message so
  // a stale job cursor can never re-fetch already-archived pages.
  let cursor = job.cursorMid;
  if (isBackfillLike(job.jobKind) || !cursor) {
    const state = await db.groups.getState(account.id, group.id);
    cursor = cursor && state.oldestMid && isBackfillLike(job.jobKind)
      ? (compareMessageId(cursor, state.oldestMid) <= 0 ? cursor : state.oldestMid)
      : cursor || state.oldestMid;
  }
  // Established cursors already define the next page. Only a fresh task needs
  // an archive lookup; catchup progress does not need a crawl-state read either.
  cursor ||= await db.messages.oldestMessageId(account.id, group.id) || '0';

  // A prior quantum may have durably advanced the cursor/session to the target
  // and then lost its lease before the fenced terminal transition. Do not ask
  // the upstream for another page (which may now be empty); the persisted cursor
  // is already proof that the boundary was reached.
  if (job.jobKind === 'catchup' && shouldStopCatchupAt(cursor, job.targetMid)) {
    await finish({
      fetchedCount: job.fetchedCount,
      savedCount: job.savedCount,
      exhausted: true,
      cursorMid: job.targetMid,
      pagesDone: job.pagesDone,
      completionReason: 'target-reached',
    });
    return 'processed';
  }

  try {
    // Jobs created before the upstream count limit was enforced may still carry
    // 51–100. Clamp durable legacy state instead of creating a retry loop.
    const requestCount = clampQueryMessagesCount(job.requestCount);
    const page = await timing.measure('request', () => fetchHistoryPage(gateway, group.id, cursor, requestCount, {
      onRequestTiming: ({ governorWaitMs, upstreamMs }) => {
        timing.fields.governorWaitMs = Number(timing.fields.governorWaitMs ?? 0) + Math.round(governorWaitMs);
        timing.fields.upstreamMs = Number(timing.fields.upstreamMs ?? 0) + Math.round(upstreamMs);
        timing.fields.requestAttempts = Number(timing.fields.requestAttempts ?? 0) + 1;
      },
    }));
    const messages = page.messages;
    if (!messages.length) {
      // Empty upstream page. For a catch-up short of its target this is a stall,
      // not the end of history — retry rather than falsely succeed (defect 3).
      if (job.jobKind === 'catchup') {
        await catchupStall({
          fetchedCount: job.fetchedCount, savedCount: job.savedCount,
          pagesDone: job.pagesDone, cursorMid: cursor,
        });
        return 'processed';
      }
      await finish({
        fetchedCount: job.fetchedCount, savedCount: job.savedCount, exhausted: true,
        cursorMid: cursor, pagesDone: job.pagesDone, completionReason: 'exhausted',
      });
      return 'processed';
    }

    const p = await timing.measure('persist', () => persistMessagesAtomically(
      db,
      group,
      messages,
      fidQueue,
      ingestSourceForJob(job.jobKind),
      async (tx, persisted) => {
        if (!persisted.oldestMid || persisted.oldestMid === cursor) return;
        if (job.jobKind === 'catchup') {
          if (job.sessionId != null) {
            await tx.groups.updateSessionOldest(
              job.sessionId,
              shouldStopCatchupAt(persisted.oldestMid, job.targetMid) ? job.targetMid! : persisted.oldestMid,
            );
          }
        } else {
          await tx.groups.advanceOldestMid(group.accountId, group.id, persisted.oldestMid, {
            touchLastHistoryAt: true,
          });
        }
      },
    ));
    Object.assign(timing.fields, { fetched: messages.length, saved: p.saved });
    ctx.governor?.recordPagePersisted(p.saved);
    const fetchedCount = job.fetchedCount + messages.length;
    const savedCount = job.savedCount + p.saved;
    const pagesDone = job.pagesDone + 1;
    jobLog.info({ page: pagesDone, fetched: messages.length, saved: p.saved, oldest: p.oldestMid }, 'history job page');

    // Cursor did not advance. For a backfill this is the true beginning of
    // history (legitimate exhaustion). For a catch-up short of its target it is a
    // stall — the upstream stopped paginating before the gap closed — so retry
    // instead of sealing a false success (defect 3).
    if (!p.oldestMid || p.oldestMid === cursor) {
      if (job.jobKind === 'catchup') {
        if (!shouldStopCatchupAt(p.oldestMid || cursor, job.targetMid)) {
          await catchupStall({ fetchedCount, savedCount, pagesDone, cursorMid: p.oldestMid || cursor });
          return 'processed';
        }
        // A repeated boundary page can legitimately fail to advance while still
        // containing the target MID. That is target-reached, never exhausted.
        await finish({
          fetchedCount, savedCount, exhausted: true, cursorMid: job.targetMid,
          pagesDone, completionReason: 'target-reached', lastMessageTime: p.lastMessageTime,
        });
        return 'processed';
      }
      await finish({
        fetchedCount, savedCount, exhausted: true, cursorMid: p.oldestMid || cursor,
        pagesDone, completionReason: 'exhausted', lastMessageTime: p.lastMessageTime,
      });
      return 'processed';
    }

    // Catch-up jobs stop when they reach (or pass) the target session's newest mid.
    if (job.jobKind === 'catchup' && shouldStopCatchupAt(p.oldestMid, job.targetMid)) {
      if (job.sessionId != null) await db.groups.updateSessionOldest(job.sessionId, job.targetMid!);
      await finish({
        fetchedCount, savedCount, exhausted: true, cursorMid: job.targetMid,
        pagesDone, completionReason: 'target-reached', lastMessageTime: p.lastMessageTime,
      });
      return 'processed';
    }

    // Manual and initial-backfill jobs honor their page budget.
    if (job.jobKind !== 'catchup' && job.jobKind !== 'backfill' && pagesDone >= job.requestedPages) {
      await finish({
        fetchedCount, savedCount, exhausted: false, cursorMid: p.oldestMid,
        pagesDone, completionReason: 'page-limit', lastMessageTime: p.lastMessageTime,
      });
      return 'processed';
    }

    // Otherwise: release with the next due time. Backfill-like jobs pace via
    // their configured interval; catch-up jobs use a jittered floor; manual pages
    // keep the existing next-loop behavior.
    const baseNextRunDelaySeconds = isBackfillLike(job.jobKind)
      ? Math.max(1, job.intervalSeconds)
      : job.jobKind === 'catchup'
        ? catchupDelaySeconds(ctx.catchupIntervalMsRange)
        : 0;
    const nextRunDelaySeconds = baseNextRunDelaySeconds * (ctx.governor?.queuePacingMultiplier() ?? 1);
    timing.fields.nextRunDelaySeconds = nextRunDelaySeconds;
    const released = await timing.measure('release', () => db.groups.releaseHistoryJob(job.id, fence, {
      nextRunAt: 0, nextRunDelaySeconds, fetchedCount, savedCount, pagesDone, attempts: 0, cursorMid: p.oldestMid,
    }));
    if (!released) {
      // Lease expired mid-page and someone else took over — their progress wins.
      jobLog.warn('history job lease lost during page; release skipped');
    }
    await timing.measure('publish', async () => {
      const updated = await db.groups.getHistoryJob(job.id);
      if (updated) await publishHistoryJobUpdate(publisher, updated);
    });
  } catch (error) {
    const summary = summarizeError(error);
    const errorText = formatErrorSummary('history page failed', summary);
    if (isSessionFailure(error)) {
      const cooldownSeconds = Math.max(
        1,
        ctx.governor
          ? Math.ceil(ctx.governor.sessionFailureDelayMs(SESSION_FAILURE_COOLDOWN_SECONDS * 1000) / 1000)
          : SESSION_FAILURE_COOLDOWN_SECONDS,
      );
      jobLog.warn({ ...errorSummaryLogFields(summary), code: error.code, cooldownSeconds }, 'history job paused for account session failure');
      await db.groups.releaseHistoryJob(job.id, fence, {
        nextRunAt: 0,
        nextRunDelaySeconds: cooldownSeconds,
        attempts: job.attempts,
      });
      return 'processed';
    }

    const attempts = job.attempts + 1;

    if (attempts >= HISTORY_JOB_MAX_ATTEMPTS) {
      jobLog.warn({ ...errorSummaryLogFields(summary), attempts }, 'history job failed permanently');
      const failed = await db.groups.failHistoryJob(job.id, errorText, { attempts }, fence);
      if (failed) await publishHistoryJobUpdate(publisher, failed);
    } else {
      const delaySeconds = historyJobRetryDelaySeconds(attempts);
      jobLog.warn({ ...errorSummaryLogFields(summary), attempts, retryInSeconds: delaySeconds }, 'history job page failed; will retry');
      await db.groups.releaseHistoryJob(job.id, fence, {
        nextRunAt: 0,
        nextRunDelaySeconds: delaySeconds,
        attempts,
      });
    }
  }
  return 'processed';
}
