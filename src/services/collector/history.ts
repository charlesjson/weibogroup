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

/** How long one claimed page may take before another worker may reclaim the job. */
const HISTORY_JOB_LEASE_SECONDS = Number(process.env.HISTORY_JOB_LEASE_SEC || 120);
/** Transient errors are retried with backoff; only this many consecutive failures kill a job. */
const HISTORY_JOB_MAX_ATTEMPTS = Number(process.env.HISTORY_JOB_MAX_ATTEMPTS || 5);
/** Phase-1 account-class failures pause the job without burning attempts until the governor owns cooldowns. */
const SESSION_FAILURE_COOLDOWN_SECONDS = Number(process.env.WEIBO_SESSION_FAILURE_COOLDOWN_SEC || 300);

/** Capability the history pipeline actually needs from the database. */
type HistoryDb = Pick<ChatDatabase, 'groups' | 'messages' | 'alerts' | 'withTransaction'>;

const DEFAULT_PROFILE_SYNC_INTERVAL_SECONDS = 24 * 60 * 60;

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
 * from the maintenance pass, which fires regardless of breaker state. Returns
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
  const repaired = await db.groups.reconcileClockSkewedHistoryJobs(accountId, now);
  for (const job of repaired) {
    await publishHistoryJobUpdate(publisher, job);
  }
  return repaired;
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
  profileSync?: (group: ResolvedGroup) => Promise<void>;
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
  const { db, gateway, publisher, account, fidQueue, owner } = ctx;
  const acquisitionPaused = ctx.governor?.shouldPauseBackgroundWork() ?? false;
  const futureReclaimGraceSeconds = Math.max(3600, SESSION_FAILURE_COOLDOWN_SECONDS + 3600);
  const job = await db.groups.claimDueHistoryJob(
    account.id,
    owner,
    HISTORY_JOB_LEASE_SECONDS,
    futureReclaimGraceSeconds,
    acquisitionPaused || ctx.onlyCanceling === true,
  );
  if (!job) return 'idle';

  const jobLog = ctx.log.child({ jobId: job.id, jobKind: job.jobKind });

  // The operator's "stop" button flipped this job to `canceling`; the claim gives
  // it top priority so the stop is sealed before any new page work starts.
  if (job.status === 'canceling') {
    const stopped = await db.groups.markHistoryJobCanceled(job.id, {
      fetchedCount: job.fetchedCount,
      savedCount: job.savedCount,
      cursorMid: job.cursorMid,
    });
    if (stopped) {
      await publishHistoryJobUpdate(publisher, stopped);
      jobLog.info({ fetched: stopped.fetchedCount, saved: stopped.savedCount }, 'history job canceled by operator');
    }
    return 'processed';
  }

  const groupRow = await db.groups.getGroup(account.id, job.groupId);
  const group: ResolvedGroup = {
    accountId: account.id,
    id: job.groupId,
    name: groupRow?.name ?? job.groupId,
  };

  if (job.jobKind === 'profile-sync') {
    try {
      if (!ctx.profileSync) throw new Error('profile-sync job has no profileSync handler');
      await ctx.profileSync(group);
      const completed = await db.groups.completeHistoryJob(job.id, {
        fetchedCount: job.fetchedCount,
        savedCount: job.savedCount,
        exhausted: false,
        cursorMid: job.cursorMid,
        pagesDone: job.pagesDone + 1,
        completionReason: 'page-limit',
      });
      if (completed) await publishHistoryJobUpdate(publisher, completed);
      const intervalSeconds = Math.max(1, ctx.profileSyncIntervalSeconds ?? job.intervalSeconds ?? DEFAULT_PROFILE_SYNC_INTERVAL_SECONDS);
      const next = await db.groups.enqueueProfileSyncJob(account.id, job.groupId, { intervalSeconds, nextRunDelaySeconds: intervalSeconds });
      await publishHistoryJobUpdate(publisher, next);
      jobLog.info({ nextRunAt: next.nextRunAt }, 'profile-sync job completed and re-enqueued');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isSessionFailure(error)) {
        const cooldownSeconds = Math.max(
          1,
          ctx.governor
            ? Math.ceil(ctx.governor.sessionFailureDelayMs(SESSION_FAILURE_COOLDOWN_SECONDS * 1000) / 1000)
            : SESSION_FAILURE_COOLDOWN_SECONDS,
        );
        await db.groups.releaseHistoryJob(job.id, owner, {
          nextRunAt: 0,
          nextRunDelaySeconds: cooldownSeconds,
          attempts: job.attempts,
        });
        jobLog.warn({ code: error.code, cooldownSeconds }, 'profile-sync paused for account session failure');
        return 'processed';
      }
      const attempts = job.attempts + 1;
      if (attempts >= HISTORY_JOB_MAX_ATTEMPTS) {
        const failed = await db.groups.failHistoryJob(job.id, message);
        if (failed) await publishHistoryJobUpdate(publisher, failed);
        const intervalSeconds = Math.max(1, ctx.profileSyncIntervalSeconds ?? job.intervalSeconds ?? DEFAULT_PROFILE_SYNC_INTERVAL_SECONDS);
        const next = await db.groups.enqueueProfileSyncJob(account.id, job.groupId, { intervalSeconds, nextRunDelaySeconds: intervalSeconds });
        await publishHistoryJobUpdate(publisher, next);
        jobLog.warn({ nextRunAt: next.nextRunAt }, 'profile-sync job failed permanently; next periodic sync queued');
      } else {
        await db.groups.releaseHistoryJob(job.id, owner, {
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
  }): Promise<void> => {
    const completed = await db.groups.completeHistoryJob(job.id, patch);
    if (patch.completionReason === 'target-reached' && job.sessionId != null) {
      // Catch-up reached the previous session: seal gap_filled_at so findGaps()
      // stops treating this pair as a gap.
      await db.groups.sealGap(job.sessionId);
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
    if (completed) {
      await publishHistoryJobUpdate(publisher, completed);
      jobLog.info(
        { fetched: completed.fetchedCount, saved: completed.savedCount, reason: patch.completionReason },
        'history job finished',
      );
    }
  };

  // A configured duration expires the job even if pages remain.
  const deadlineMs = historyJobDeadlineMs(job.startedAt, job.durationSeconds);
  if (deadlineMs !== undefined && await db.groups.currentEpoch() * 1000 >= deadlineMs) {
    await finish({
      fetchedCount: job.fetchedCount, savedCount: job.savedCount, exhausted: false,
      cursorMid: job.cursorMid, pagesDone: job.pagesDone, completionReason: 'duration',
    });
    return 'processed';
  }

  // First quantum for this job → announce it as running.
  if (job.pagesDone === 0 && job.fetchedCount === 0) {
    await publishHistoryJobUpdate(publisher, { ...job, status: 'running' });
    jobLog.info({ cursor: job.cursorMid }, 'history job started');
  }

  // Resolve the page cursor. Backfills clamp to the true oldest stored message so
  // a stale job cursor can never re-fetch already-archived pages.
  const state = await db.groups.getState(account.id, group.id);
  const oldestStoredMid = await db.messages.oldestMessageId(account.id, group.id);
  const backfillCursor = job.cursorMid && state.oldestMid
    ? (compareMessageId(job.cursorMid, state.oldestMid) <= 0 ? job.cursorMid : state.oldestMid)
    : state.oldestMid || job.cursorMid;
  const cursor = (
    isBackfillLike(job.jobKind)
      ? backfillCursor
      : job.cursorMid || state.oldestMid
  ) || oldestStoredMid || '0';

  try {
    const page = await fetchHistoryPage(gateway, group.id, cursor, job.requestCount);
    const messages = page.messages;
    if (!messages.length) {
      await finish({
        fetchedCount: job.fetchedCount, savedCount: job.savedCount, exhausted: true,
        cursorMid: cursor, pagesDone: job.pagesDone, completionReason: 'exhausted',
      });
      return 'processed';
    }

    const p = await persistMessagesAtomically(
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
    );
    ctx.governor?.recordPagePersisted(p.saved);
    const fetchedCount = job.fetchedCount + messages.length;
    const savedCount = job.savedCount + p.saved;
    const pagesDone = job.pagesDone + 1;
    jobLog.info({ page: pagesDone, fetched: messages.length, saved: p.saved, oldest: p.oldestMid }, 'history job page');

    // Cursor did not advance → the true beginning of history.
    if (!p.oldestMid || p.oldestMid === cursor) {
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
    const released = await db.groups.releaseHistoryJob(job.id, owner, {
      nextRunAt: 0, nextRunDelaySeconds, fetchedCount, savedCount, pagesDone, attempts: 0, cursorMid: p.oldestMid,
    });
    if (!released) {
      // Lease expired mid-page and someone else took over — their progress wins.
      jobLog.warn('history job lease lost during page; release skipped');
    }
    const updated = await db.groups.getHistoryJob(job.id);
    if (updated) await publishHistoryJobUpdate(publisher, updated);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const cause = (error instanceof Error ? (error as { cause?: unknown }).cause : undefined);
    const causeMsg = cause instanceof Error ? cause.message : (cause != null ? String(cause) : undefined);
    const errorText = causeMsg ? `${message} | cause: ${causeMsg}` : message;
    if (isSessionFailure(error)) {
      const cooldownSeconds = Math.max(
        1,
        ctx.governor
          ? Math.ceil(ctx.governor.sessionFailureDelayMs(SESSION_FAILURE_COOLDOWN_SECONDS * 1000) / 1000)
          : SESSION_FAILURE_COOLDOWN_SECONDS,
      );
      jobLog.warn({ err: message, code: error.code, cooldownSeconds }, 'history job paused for account session failure');
      await db.groups.releaseHistoryJob(job.id, owner, {
        nextRunAt: 0,
        nextRunDelaySeconds: cooldownSeconds,
        attempts: job.attempts,
      });
      return 'processed';
    }

    const attempts = job.attempts + 1;

    if (attempts >= HISTORY_JOB_MAX_ATTEMPTS) {
      jobLog.warn({ err: message, cause: causeMsg, attempts }, 'history job failed permanently');
      const failed = await db.groups.failHistoryJob(job.id, errorText);
      if (failed) await publishHistoryJobUpdate(publisher, failed);
    } else {
      const delaySeconds = historyJobRetryDelaySeconds(attempts);
      jobLog.warn({ err: message, cause: causeMsg, attempts, retryInSeconds: delaySeconds }, 'history job page failed; will retry');
      await db.groups.releaseHistoryJob(job.id, owner, {
        nextRunAt: 0,
        nextRunDelaySeconds: delaySeconds,
        attempts,
      });
    }
  }
  return 'processed';
}
