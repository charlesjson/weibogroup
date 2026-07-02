import type { Page } from 'playwright';
import type { AppConfig } from '../../config.js';
import { ChatDatabase } from '../../db/index.js';
import type { Logger } from '../../logger.js';
import { queryGroupMessages } from '../../weibo/api.js';
import { compareMessageId } from '../../utils/message-id.js';
import { sleep } from '../../utils/navigation.js';
import type { EventPublisher } from '../../event-bus.js';
import type { FidWorkQueue } from './fid-queue.js';
import { persistMessages, publishLatestUpdate } from './messages.js';
import type { ResolvedGroup, RuntimeAccount } from './types.js';

export function shouldStopCatchupAt(oldestMid: string, targetMid: string | undefined): boolean {
  return Boolean(targetMid && compareMessageId(oldestMid, targetMid) <= 0);
}

export function historyJobDeadlineMs(startedAt: number | undefined, durationSeconds: number): number | undefined {
  if (!startedAt || durationSeconds <= 0) return undefined;
  return (startedAt + durationSeconds) * 1000;
}

type HistoryJobWaitResult = 'elapsed' | 'canceled' | 'duration' | 'shutdown';

async function waitForHistoryJobInterval(
  db: ChatDatabase,
  jobId: number,
  delayMs: number,
  deadlineMs: number | undefined,
  shouldStop: () => boolean,
  onTick?: () => Promise<void>,
): Promise<HistoryJobWaitResult> {
  const intervalDeadline = Date.now() + delayMs;
  while (Date.now() < intervalDeadline) {
    if (shouldStop()) return 'shutdown';
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) return 'duration';
    if (await db.groups.getHistoryJobStatus(jobId) === 'canceling') return 'canceled';
    // Run account maintenance during the pacing wait too, so heartbeats/polling
    // stay on schedule even when the backfill interval is long (P0-2). Cheap:
    // each maintenance branch only acts when its own timer is due.
    if (onTick) await onTick().catch(() => undefined);
    const nextCheckAt = Math.min(intervalDeadline, deadlineMs ?? Number.MAX_SAFE_INTEGER);
    await sleep(Math.min(500, Math.max(0, nextCheckAt - Date.now())));
  }
  if (shouldStop()) return 'shutdown';
  if (deadlineMs !== undefined && Date.now() >= deadlineMs) return 'duration';
  if (await db.groups.getHistoryJobStatus(jobId) === 'canceling') return 'canceled';
  return 'elapsed';
}

export async function crawlHistory(
  db: ChatDatabase,
  page: Page,
  config: AppConfig,
  group: ResolvedGroup,
  fidQueue: FidWorkQueue,
  log: Logger,
): Promise<void> {
  // Always start from the actual oldest message in the DB (not a cached value), so
  // every restart continues exactly where the previous history crawl left off.
  let max = await db.messages.oldestMessageId(group.accountId, group.id) || '0';

  for (let pageNo = 0; pageNo < config.historyScrollPages; pageNo += 1) {
    const apiResult = await queryGroupMessages(page, group.id, max, config.queryCount);
    const messages = apiResult.messages || [];
    if (!messages.length) break;

    const p = await persistMessages(db, group, messages, fidQueue);
    log.info({ page: pageNo + 1, fetched: messages.length, saved: p.saved, oldest: p.oldestMid }, 'history page');

    if (!p.oldestMid || p.oldestMid === max) break;
    max = p.oldestMid;
    await db.groups.updateState(group.accountId, group.id, { oldestMid: p.oldestMid, lastHistoryAt: Math.floor(Date.now() / 1000) });
    await page.waitForTimeout(1000);
  }
}

export async function initSessionAndQueueGapFills(
  db: ChatDatabase,
  page: Page,
  config: AppConfig,
  publisher: EventPublisher,
  group: ResolvedGroup,
  fidQueue: FidWorkQueue,
  log: Logger,
): Promise<void> {
  const result = await queryGroupMessages(page, group.id, '0', config.queryCount);
  const messages = result.messages || [];
  if (!messages.length) return;

  // Save first page. newestMid gets MAX semantics → A_new is pinned immediately.
  const p = await persistMessages(db, group, messages, fidQueue);
  if (p.saved > 0) await publishLatestUpdate(publisher, group, p, 'startup');

  if (!p.newestMid || !p.oldestMid) return;

  // Record this startup as a new session row: A = newest now, B = oldest in first page.
  // B will decrease toward A of the previous session as the catch-up job runs.
  const session = await db.groups.createSession(group.accountId, group.id, p.newestMid, p.oldestMid);
  log.info({ sessionId: session.id, newest: p.newestMid, oldest: p.oldestMid }, 'session created');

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

async function publishHistoryJobUpdate(
  publisher: EventPublisher,
  job: {
    id: number;
    accountId: string;
    groupId: string;
    status: 'queued' | 'running' | 'succeeded' | 'failed' | 'canceling' | 'canceled';
    fetchedCount: number;
    savedCount: number;
    exhausted: boolean;
    cursorMid?: string;
    error?: string;
  },
): Promise<void> {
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

export async function processHistoryJobs(
  db: ChatDatabase,
  page: Page,
  config: AppConfig,
  publisher: EventPublisher,
  account: RuntimeAccount,
  fidQueue: FidWorkQueue,
  shouldStop: () => boolean,
  log: Logger,
  // Invoked between pages (and during pacing waits) so long-running history jobs
  // no longer monopolize the account loop and starve heartbeats/polling (P0-2).
  onMaintenance?: () => Promise<void>,
): Promise<void> {
  for (;;) {
    if (shouldStop()) return;
    const job = await db.groups.claimNextHistoryJob(account.id);
    if (!job) return;

    const groupRow = (await db.groups.listGroups(account.id)).find((row) => String(row.groupId) === job.groupId);
    const group: ResolvedGroup = {
      accountId: account.id,
      id: job.groupId,
      name: String(groupRow?.name ?? job.groupId),
    };
    const state = await db.groups.getState(account.id, group.id);
    const oldestStoredMid = await db.messages.oldestMessageId(account.id, group.id);
    const backfillCursor = job.cursorMid && state.oldestMid
      ? (compareMessageId(job.cursorMid, state.oldestMid) <= 0 ? job.cursorMid : state.oldestMid)
      : state.oldestMid || job.cursorMid;
    let cursor = (
      job.jobKind === 'backfill'
        ? backfillCursor
        : job.cursorMid || state.oldestMid
    ) || oldestStoredMid || '0';
    let fetchedCount = job.fetchedCount;
    let savedCount = job.savedCount;
    let exhausted = false;
    let canceled = false;
    let durationReached = false;
    let lastLastMessageTime: number | undefined;
    const deadlineMs = historyJobDeadlineMs(job.startedAt, job.durationSeconds);

    const jobLog = log.child({ jobId: job.id, jobKind: job.jobKind });
    try {
      jobLog.info({ cursor }, 'history job started');
      await publishHistoryJobUpdate(publisher, {
        id: job.id,
        accountId: account.id,
        groupId: group.id,
        status: 'running',
        fetchedCount,
        savedCount,
        exhausted: false,
        cursorMid: cursor,
      });

      // catchup + backfill run until the target/beginning is reached, ignoring requestedPages.
      const unbounded = job.jobKind === 'catchup' || job.jobKind === 'backfill';
      const maxPages = unbounded ? Number.MAX_SAFE_INTEGER : job.requestedPages;
      for (let pageNo = 0; pageNo < maxPages; pageNo += 1) {
        // A collector shutdown must leave the job resumable, not mark it complete.
        if (shouldStop()) return;
        if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
          durationReached = true;
          break;
        }
        // The operator's "stop" button flips a running job to `canceling`. Notice it
        // between pages and bail gracefully — the current page's data is already saved.
        if (await db.groups.getHistoryJobStatus(job.id) === 'canceling') {
          canceled = true;
          break;
        }
        let result = await queryGroupMessages(page, group.id, cursor, job.requestCount);
        let messages = result.messages || [];
        if (!messages.length && job.requestCount !== 30) {
          result = await queryGroupMessages(page, group.id, cursor, 30);
          messages = result.messages || [];
        }
        if (!messages.length) {
          exhausted = true;
          break;
        }

        fetchedCount += messages.length;
        const p = await persistMessages(db, group, messages, fidQueue);
        savedCount += p.saved;
        lastLastMessageTime = p.lastMessageTime;
        jobLog.info({ page: pageNo + 1, fetched: messages.length, saved: p.saved, oldest: p.oldestMid }, 'history job page');

        // Store every completed page so polling/WebSocket clients can display
        // live counts and interrupted jobs can resume from the latest cursor.
        await db.groups.updateHistoryJobProgress(job.id, {
          fetchedCount,
          savedCount,
          cursorMid: p.oldestMid || cursor,
        });

        // Yield to account maintenance between every persisted page.
        if (onMaintenance) await onMaintenance().catch(() => undefined);

        if (!p.oldestMid || p.oldestMid === cursor) {
          exhausted = true;
          cursor = p.oldestMid || cursor;
          break;
        }

        // For catch-up jobs: stop when we reach (or pass) the target session's newest mid.
        if (job.jobKind === 'catchup' && shouldStopCatchupAt(p.oldestMid, job.targetMid)) {
          exhausted = true;
          cursor = job.targetMid!;
          break;
        }

        cursor = p.oldestMid;

        if (job.jobKind === 'catchup') {
          if (job.sessionId != null) await db.groups.updateSessionOldest(job.sessionId, cursor);
        } else {
          await db.groups.updateState(group.accountId, group.id, {
            oldestMid: cursor,
            lastHistoryAt: Math.floor(Date.now() / 1000),
          });
        }

        const delayMs = job.jobKind === 'backfill'
          ? Math.max(1, job.intervalSeconds) * 1000
          : (pageNo + 1 < job.requestedPages ? 1200 : 0);
        if (delayMs > 0) {
          const waitResult = await waitForHistoryJobInterval(db, job.id, delayMs, deadlineMs, shouldStop, onMaintenance);
          if (waitResult === 'shutdown') return;
          if (waitResult === 'canceled') {
            canceled = true;
            break;
          }
          if (waitResult === 'duration') {
            durationReached = true;
            break;
          }
        }
      }

      // Cancellation can arrive while the last API request/database write is in
      // flight, including on the page that exhausts history. Let the operator's
      // explicit stop win instead of overwriting `canceling` with `succeeded`.
      if (shouldStop()) return;
      if (!canceled && await db.groups.getHistoryJobStatus(job.id) === 'canceling') {
        canceled = true;
      }

      if (canceled) {
        const stopped = await db.groups.markHistoryJobCanceled(job.id, { fetchedCount, savedCount, cursorMid: cursor });
        if (stopped) {
          await publishHistoryJobUpdate(publisher, stopped);
          jobLog.info({ fetched: fetchedCount, saved: savedCount, cursor }, 'history job canceled by operator');
        }
        await page.waitForTimeout(800);
        continue;
      }

      const completed = await db.groups.completeHistoryJob(job.id, {
        fetchedCount,
        savedCount,
        exhausted,
        cursorMid: cursor,
      });
      if (durationReached) {
        jobLog.info({ fetched: fetchedCount, saved: savedCount, durationSeconds: job.durationSeconds }, 'history job duration reached');
      }

      // For catch-up jobs: seal gap_filled_at so findGaps() stops treating this pair as a gap.
      if (job.jobKind === 'catchup' && exhausted && job.sessionId != null) {
        await db.groups.sealGap(job.sessionId);
        jobLog.info({ sessionId: job.sessionId, target: job.targetMid, cursor: job.cursorMid, fetchedCount, savedCount }, 'gap sealed');
      }

      if (savedCount > 0) {
        await publisher.publishGroupUpdated({
          type: 'group-updated',
          accountId: group.accountId,
          groupId: group.id,
          newestMessageId: await db.messages.newestMessageId(group.accountId, group.id),
          lastMessageTime: lastLastMessageTime,
          source: job.jobKind === 'catchup' ? 'catchup-job' : 'history-job',
        });
      }
      if (completed) {
        await publishHistoryJobUpdate(publisher, completed);
        jobLog.info({ fetched: completed.fetchedCount, saved: completed.savedCount, exhausted: completed.exhausted }, 'history job finished');
      }
      await page.waitForTimeout(800);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const cause = (error instanceof Error ? (error as { cause?: unknown }).cause : undefined);
      const causeMsg = cause instanceof Error ? cause.message : (cause != null ? String(cause) : undefined);
      jobLog.warn({ err: message, cause: causeMsg }, 'history job failed');
      const failed = await db.groups.failHistoryJob(job.id, causeMsg ? `${message} | cause: ${causeMsg}` : message);
      if (failed) await publishHistoryJobUpdate(publisher, failed);
      await page.waitForTimeout(3000);
    }
  }
}
