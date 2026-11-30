import type { HistoryJobRecord } from '../../db/types.js';
import type { EventPublisher } from '../../event-bus.js';
import { WeiboApiError } from '../../weibo/api.js';
import { expBackoffMs } from '../../utils/backoff.js';

/** How long one claimed page may take before another worker may reclaim the job. */
export const HISTORY_JOB_LEASE_SECONDS: number = Number(process.env.HISTORY_JOB_LEASE_SEC || 120);
/** Transient errors are retried with backoff; only this many consecutive failures kill a job. */
export const HISTORY_JOB_MAX_ATTEMPTS: number = Number(process.env.HISTORY_JOB_MAX_ATTEMPTS || 5);
/** Phase-1 account-class failures pause the job without burning attempts until the governor owns cooldowns. */
export const SESSION_FAILURE_COOLDOWN_SECONDS: number = Number(
  process.env.WEIBO_SESSION_FAILURE_COOLDOWN_SEC || 300,
);

/** Retry backoff for a failed page: 10s, 20s, 40s, 80s… capped at 5 minutes. */
export function historyJobRetryDelaySeconds(attempts: number): number {
  return Math.floor(expBackoffMs(10_000, attempts, 300_000) / 1000);
}

export function isSessionFailure(error: unknown): error is WeiboApiError {
  return error instanceof WeiboApiError && (error.code === 'auth' || error.code === 'risk-control');
}

export async function publishHistoryJobUpdate(
  publisher: EventPublisher,
  job: HistoryJobRecord,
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
