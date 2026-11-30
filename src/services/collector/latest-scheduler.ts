import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import type { Logger } from '../../logger.js';
import type { EventPublisher } from '../../event-bus.js';
import type { WeiboGateway } from '../../weibo/gateway.js';
import type { FidWorkQueue } from './fid-queue.js';
import { pollLatest } from './messages.js';
import type { ResolvedGroup } from './types.js';
import { GovernorPausedError, type AccountSessionGovernor } from './governor.js';
import { initSessionAndQueueGapFills } from './history.js';
import { WeiboApiError } from '../../weibo/api.js';
import { errorSummaryLogFields, summarizeError } from '../../utils/error-summary.js';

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
  const captureSession: boolean = shouldCaptureAcquisitionOutage(
    lastSuccessfulPollMonoMs,
    nowMonoMs,
    thresholdMs,
  );
  await scheduler.triggerAll('fallback-timer', captureSession ? { captureSession: true } : undefined);
  return captureSession;
}

export function createLatestScheduler(
  db: ChatDatabase,
  gateway: WeiboGateway,
  config: AppConfig,
  publisher: EventPublisher,
  fidQueue: FidWorkQueue,
  accountId: string,
  log: Logger,
  governor?: AccountSessionGovernor,
): LatestScheduler {
  const byId = new Map<string, ResolvedGroup>();
  const running = new Set<string>();
  const pending = new Set<string>();
  const pendingSessionCapture = new Set<string>();

  function accountMustPause(error: unknown): boolean {
    return (
      error instanceof GovernorPausedError ||
      Boolean(governor?.shouldPauseBackgroundWork()) ||
      (error instanceof WeiboApiError &&
        ['auth', 'risk-control', 'rate-limit', 'malformed'].includes(error.code))
    );
  }

  async function refreshGroups(): Promise<void> {
    const groups: { accountId: string; id: string; name: string }[] = (
      await db.groups.trackedGroups(accountId)
    ).map((group) => ({
      accountId,
      id: group.groupId,
      name: group.name,
    }));
    log.info({ count: groups.length, groups: groups.map((group) => group.name) }, 'tracked groups resolved');
    byId.clear();
    for (const group of groups) byId.set(group.id, group);
  }

  async function run(
    group: ResolvedGroup,
    reason: string,
    captureSession = false,
    allowQueuedRerun = true,
  ): Promise<void> {
    if (running.has(group.id)) {
      pending.add(group.id);
      if (captureSession) pendingSessionCapture.add(group.id);
      return;
    }

    // Carry deferred recovery intent into the next turn, but do not let a hot
    // group recursively monopolize triggerAll and the maintenance loop.
    const deferredCapture: boolean = pendingSessionCapture.delete(group.id);
    captureSession = captureSession || deferredCapture;
    pending.delete(group.id);
    running.add(group.id);
    const gLog: import('pino').Logger<never, boolean> = log.child({ group: group.name });
    let accountPaused: boolean = false;
    try {
      gLog.info({ reason }, 'latest refresh triggered');
      if (captureSession) {
        await initSessionAndQueueGapFills(db, gateway, config, publisher, group, fidQueue, gLog, governor, {
          ingestSource: 'latest-poll',
          publishSource: reason,
        });
      } else {
        await pollLatest(db, gateway, config, publisher, group, reason, fidQueue, gLog, governor);
      }
    } catch (error: unknown) {
      // Recovery intent must survive a failed request/transaction, even if the
      // next trigger is an ordinary fallback or realtime refresh.
      if (captureSession) pendingSessionCapture.add(group.id);
      accountPaused = accountMustPause(error);
      throw error;
    } finally {
      running.delete(group.id);
      if (!accountPaused && allowQueuedRerun && pending.has(group.id)) {
        const queuedCapture: boolean = pendingSessionCapture.delete(group.id);
        await run(group, queuedCapture ? 'resume-recovery-queued' : 'queued-update', queuedCapture, false);
      }
    }
  }

  return {
    refreshGroups,
    has(groupId: string): boolean {
      return byId.has(groupId);
    },
    async trigger(groupId: string, reason: string, options: LatestTriggerOptions = {}): Promise<void> {
      const group: ResolvedGroup | undefined = byId.get(groupId);
      if (group) await run(group, reason, options.captureSession);
    },
    async triggerAll(reason: string, options: LatestTriggerOptions = {}): Promise<void> {
      await refreshGroups();
      const failures: unknown[] = [];
      for (const group of byId.values()) {
        try {
          await run(group, reason, options.captureSession);
        } catch (error: unknown) {
          if (accountMustPause(error)) throw error;
          failures.push(error);
          log.warn(
            { groupId: group.id, reason, ...errorSummaryLogFields(summarizeError(error)) },
            'latest group refresh failed; continuing sweep',
          );
        }
      }
      // A partial sweep must not advance account-level lastPollOk or clear
      // outage recovery; successful groups have already committed independently.
      if (failures.length)
        throw new AggregateError(failures, `Latest refresh failed for ${failures.length} group(s)`);
    },
    groups(): ResolvedGroup[] {
      return [...byId.values()];
    },
  };
}
