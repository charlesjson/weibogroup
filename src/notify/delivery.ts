import type { ChatDatabase } from '../db/index.js';
import type { Logger } from '../logger.js';
import type { NotifyAlert } from './render.js';
import { applyPushDeliveryResult, type PushDeliveryResult } from './push-worker.js';

export type PushJobRow = Awaited<ReturnType<ChatDatabase['rules']['claimPushJobs']>>[number];

/**
 * The alert-delivery seam. A platform worker supplies one adapter; everything
 * else in a push job's life — payload parsing, the sent/failed/dead state
 * machine, retry backoff, activity logging, the claim loop — lives behind
 * deliverPushJob/createPushJobPump and must not be re-implemented per platform.
 */
export interface AlertDeliveryAdapter {
  platform: string;
  /**
   * Send one alert. Return the delivery result; set `permanent: true` to
   * force a dead-letter without retry (e.g. the channel config no longer
   * exists). Thrown errors are treated as retryable failures.
   */
  send(job: PushJobRow, alert: NotifyAlert): Promise<PushDeliveryResult>;
  /** Post-success hook (e.g. chat-metadata backfill). Errors are logged and swallowed. */
  onSent?(job: PushJobRow): Promise<void>;
}

/**
 * Parse a push job's alert payload — the only place payload fields default.
 * Returns undefined for malformed JSON: a payload that cannot parse today
 * cannot parse tomorrow either, so the job is dead-lettered, not retried.
 */
export function parseAlertPayload(alertJson: string): NotifyAlert | undefined {
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(alertJson) as unknown;
    if (!parsed || typeof parsed !== 'object') return undefined;
    raw = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  return {
    matchedKeywords: Array.isArray(raw.matchedKeywords) ? raw.matchedKeywords.map(String) : [],
    senderName: typeof raw.senderName === 'string' ? raw.senderName : '',
    content: typeof raw.content === 'string' ? raw.content : '',
    groupName: typeof raw.groupName === 'string' ? raw.groupName : '',
    messageTime: typeof raw.messageTime === 'number' ? raw.messageTime : Math.floor(Date.now() / 1000),
  };
}

export async function deliverPushJob(
  db: ChatDatabase,
  adapter: AlertDeliveryAdapter,
  job: PushJobRow,
  log?: Logger,
): Promise<void> {
  if (!job.claimToken) return;
  const base: {
    ownerUserId: string;
    platform: string;
    channelConfigId: number;
    chatId: string;
    jobId: number;
    claimToken: string;
    attempts: number;
  } = {
    ownerUserId: job.ownerUserId,
    platform: adapter.platform,
    channelConfigId: job.channelConfigId,
    chatId: job.targetChat,
    jobId: job.id,
    claimToken: job.claimToken,
    attempts: job.attempts,
  };
  const accepted: boolean = await db.beginPushJobDelivery(job as PushJobRow & { claimToken: string });
  if (!accepted) return;

  const alert: NotifyAlert | undefined = parseAlertPayload(job.alertJson);
  let result: PushDeliveryResult;
  if (!alert) {
    result = { ok: false, description: 'malformed alert payload', permanent: true };
  } else {
    try {
      // Intentionally outside every database transaction: slow providers must
      // not occupy a pool connection or block channel administration.
      result = await adapter.send(job, alert);
    } catch (error: unknown) {
      result = { ok: false, description: error instanceof Error ? error.message : String(error) };
    }
  }
  const applied: boolean = await db.withPushJobResult((repos) =>
    applyPushDeliveryResult(repos, { ...base, result }),
  );
  if (!applied) return;
  if (result.ok && adapter.onSent) {
    try {
      await adapter.onSent(job);
    } catch (error: unknown) {
      log?.warn(
        {
          err: error instanceof Error ? error.message : String(error),
          platform: adapter.platform,
          jobId: job.id,
          target: job.targetChat,
        },
        'push post-send hook failed',
      );
    }
  }
}

export interface PushJobPump {
  /** Claim and deliver one batch. `final` overrides the shutdown guard for the last drain. */
  run(final?: boolean): Promise<void>;
  /** True while a batch is in flight — shutdown waits on this before the final drain. */
  isRunning(): boolean;
}

export function createPushJobPump(opts: {
  db: ChatDatabase;
  adapter: AlertDeliveryAdapter;
  /** Refresh platform channel caches (bot/config rows) before each drain. */
  refresh?: () => Promise<unknown>;
  isShuttingDown?: () => boolean;
  batchSize?: number;
  log?: Logger;
}): PushJobPump {
  let running: boolean = false;
  const batchSize: number = opts.batchSize ?? 50;
  const shuttingDown = (): boolean => opts.isShuttingDown?.() ?? false;
  return {
    isRunning: () => running,
    async run(final = false): Promise<void> {
      if (running || (shuttingDown() && !final)) return;
      running = true;
      try {
        await opts.refresh?.();
        const jobs: Awaited<ReturnType<typeof opts.db.rules.claimPushJobs>> =
          await opts.db.rules.claimPushJobs(opts.adapter.platform, batchSize);
        if (jobs.length > 0)
          opts.log?.info({ count: jobs.length, platform: opts.adapter.platform }, 'claimed push_jobs');
        for (const job of jobs) {
          if (shuttingDown() && !final) break;
          await deliverPushJob(opts.db, opts.adapter, job, opts.log);
        }
      } finally {
        running = false;
      }
    },
  };
}
