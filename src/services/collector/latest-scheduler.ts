import type { Page } from 'playwright';
import type { AppConfig } from '../../config.js';
import { ChatDatabase } from '../../db/index.js';
import type { Logger } from '../../logger.js';
import type { EventPublisher } from '../../event-bus.js';
import type { WeiboGateway } from '../../weibo/gateway.js';
import { trackedGroups } from './accounts.js';
import type { FidWorkQueue } from './fid-queue.js';
import { pollLatest } from './messages.js';
import type { ResolvedGroup, RuntimeAccount } from './types.js';
import type { AccountSessionGovernor } from './governor.js';
import { initSessionAndQueueGapFills } from './history.js';

export interface LatestTriggerOptions {
  /** Persist a new session boundary and queue any gap to the prior boundary. */
  captureSession?: boolean;
}

export interface LatestScheduler {
  refreshGroups(): Promise<void>;
  has(groupId: string): boolean;
  trigger(groupId: string, reason: string, options?: LatestTriggerOptions): Promise<void>;
  triggerAll(reason: string, options?: LatestTriggerOptions): Promise<void>;
  groups(): ResolvedGroup[];
}

export function shouldCaptureAcquisitionOutage(
  lastSuccessfulPollMonoMs: number,
  nowMonoMs: number,
  thresholdMs: number,
): boolean {
  return nowMonoMs - lastSuccessfulPollMonoMs >= Math.max(1, thresholdMs);
}

export async function triggerFallbackPollWithRecovery(
  scheduler: Pick<LatestScheduler, 'triggerAll'>,
  lastSuccessfulPollMonoMs: number,
  nowMonoMs: number,
  thresholdMs: number,
): Promise<boolean> {
  const captureSession = shouldCaptureAcquisitionOutage(
    lastSuccessfulPollMonoMs,
    nowMonoMs,
    thresholdMs,
  );
  await scheduler.triggerAll('fallback-timer', captureSession ? { captureSession: true } : undefined);
  return captureSession;
}

export function createLatestScheduler(
  db: ChatDatabase,
  page: Page,
  gateway: WeiboGateway,
  config: AppConfig,
  publisher: EventPublisher,
  fidQueue: FidWorkQueue,
  account: RuntimeAccount,
  log: Logger,
  governor?: AccountSessionGovernor,
): LatestScheduler {
  const byId = new Map<string, ResolvedGroup>();
  const running = new Set<string>();
  const pending = new Set<string>();
  const pendingSessionCapture = new Set<string>();

  async function refreshGroups(): Promise<void> {
    const groups = await trackedGroups(db, page, account, log);
    byId.clear();
    for (const group of groups) byId.set(group.id, group);
  }

  async function run(group: ResolvedGroup, reason: string, captureSession = false, allowQueuedRerun = true): Promise<void> {
    if (running.has(group.id)) {
      pending.add(group.id);
      if (captureSession) pendingSessionCapture.add(group.id);
      return;
    }

    // Carry deferred recovery intent into the next turn, but do not let a hot
    // group recursively monopolize triggerAll and the maintenance loop.
    const deferredCapture = pendingSessionCapture.delete(group.id);
    captureSession = captureSession || deferredCapture;
    pending.delete(group.id);
    running.add(group.id);
    const gLog = log.child({ group: group.name });
    try {
      gLog.info({ reason }, 'latest refresh triggered');
      if (captureSession) {
        await initSessionAndQueueGapFills(
          db,
          gateway,
          config,
          publisher,
          group,
          fidQueue,
          gLog,
          governor,
          { ingestSource: 'latest-poll', publishSource: reason },
        );
      } else {
        await pollLatest(db, gateway, config, publisher, group, reason, fidQueue, gLog, governor);
      }
    } finally {
      running.delete(group.id);
      if (allowQueuedRerun && pending.has(group.id)) {
        const queuedCapture = pendingSessionCapture.delete(group.id);
        await run(group, queuedCapture ? 'resume-recovery-queued' : 'queued-update', queuedCapture, false);
      }
    }
  }

  return {
    async refreshGroups(): Promise<void> {
      await refreshGroups();
    },
    has(groupId: string): boolean {
      return byId.has(groupId);
    },
    async trigger(groupId: string, reason: string, options: LatestTriggerOptions = {}): Promise<void> {
      const group = byId.get(groupId);
      if (group) await run(group, reason, options.captureSession);
    },
    async triggerAll(reason: string, options: LatestTriggerOptions = {}): Promise<void> {
      await refreshGroups();
      for (const group of byId.values()) await run(group, reason, options.captureSession);
    },
    groups(): ResolvedGroup[] {
      return [...byId.values()];
    },
  };
}
