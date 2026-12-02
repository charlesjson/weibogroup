import type { WeiboReader } from '../../weibo/api.js';
import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import type { EventPublisher } from '../../event-bus.js';
import type { Logger } from '../../logger.js';
import { errorSummaryLogFields, summarizeError } from '../../utils/error-summary.js';
import { syncContactGroups } from './accounts.js';
import type { AccountSessionGovernor } from './governor.js';
import { triggerFallbackPollWithRecovery, type LatestScheduler } from './latest-scheduler.js';
import type { RuntimeAccount } from './types.js';
import {
  detectHostSuspendMs,
  HOST_SUSPEND_MIN_DRIFT_MS,
  monotonicNowMs,
  type ClockSample,
} from './work-timing.js';

/** Owns periodic account requests and recovery; the watchdog runs independently. */
export function createAccountMaintenance(options: {
  db: ChatDatabase;
  config: AppConfig;
  verify: () => Promise<unknown>;
  page: WeiboReader;
  account: RuntimeAccount;
  scheduler: LatestScheduler;
  governor: AccountSessionGovernor;
  publisher: EventPublisher;
  log: Logger;
  shouldStop?: () => boolean;
}): {
  runPass(): Promise<void>;
  lastSuccessfulPollAt(): number | undefined;
  stop(): Promise<void>;
} {
  const {
    db,
    config,
    verify,
    page,
    account: runtimeAccount,
    scheduler,
    governor,
    publisher,
    log,
  }: typeof options = options;
  let stopped: boolean = false;
  const isStopped = (): boolean => stopped || Boolean(options.shouldStop?.());

  const effectiveAccountId: string = runtimeAccount.id;
  const SESSION_REFRESH_INTERVAL_MS: number = 20 * 60 * 1000;
  // A stall longer than this (worker alive but not polling) triggers a recovery
  // session capture on the next poll so the window becomes a catch-up-covered gap.
  const OUTAGE_CAPTURE_THRESHOLD_MS: number = Math.max(3 * config.pollIntervalMs, 10 * 60 * 1000);
  let nextPollAt: number = monotonicNowMs() + config.pollIntervalMs;
  let nextContactSyncAt: number = monotonicNowMs() + config.contactSyncIntervalMs;
  let nextSessionRefreshAt: number = monotonicNowMs() + SESSION_REFRESH_INTERVAL_MS;
  let lastPollOkAt: number | undefined;
  let lastPollOkMonoMs: number = monotonicNowMs();
  let previousClockSample: ClockSample = { wallMs: Date.now(), monotonicMs: monotonicNowMs() };
  let resumeRecoveryPending: boolean = false;

  const refreshContacts = async (reason: string): Promise<void> => {
    try {
      await syncContactGroups(db, page, runtimeAccount, log, governor);
      nextContactSyncAt = monotonicNowMs() + config.contactSyncIntervalMs;
    } catch (error: unknown) {
      // Retry a failed contact refresh after one minute rather than on every
      // 15-second message poll, which would turn an upstream outage into a loop.
      nextContactSyncAt = monotonicNowMs() + Math.min(config.contactSyncIntervalMs, 60_000);
      log.warn(
        { reason, ...errorSummaryLogFields(summarizeError(error)) },
        'contact group sync failed; scheduled retry',
      );
    }
  };

  // Polls, recovery snapshots and probes share the account request budget.
  // DB-only liveness work (heartbeats, leases and reconcilers) runs separately
  // in the watchdog below, so a blocked upstream request cannot starve it.
  const runPass = async (): Promise<void> => {
    const now: number = monotonicNowMs();
    const clockSample: { wallMs: number; monotonicMs: number } = { wallMs: Date.now(), monotonicMs: now };
    const suspendedMs: number | undefined = detectHostSuspendMs(previousClockSample, clockSample);
    const wallStepMs: number = clockSample.wallMs - previousClockSample.wallMs;
    previousClockSample = clockSample;
    if (suspendedMs !== undefined) {
      resumeRecoveryPending = true;
      log.warn({ suspendedMs }, 'host suspend/resume detected; latest gap recovery queued');
    }
    if (wallStepMs < -HOST_SUSPEND_MIN_DRIFT_MS) {
      // Backward NTP step (e.g. bad RTC at boot corrected later). No message
      // gap opens — no time passed — but rows persisted before the step carry
      // future timestamps; the clock-skew sweep below repairs them durably.
      log.warn({ rolledBackMs: -wallStepMs }, 'backward wall-clock step detected');
    }

    if (resumeRecoveryPending && !governor.shouldPauseBackgroundWork()) {
      log.info('resume recovery triggered');
      await refreshContacts('resume-recovery');
      try {
        await scheduler.triggerAll('resume-recovery', { captureSession: true });
        lastPollOkAt = await db.groups.currentEpoch().catch(() => undefined);
        lastPollOkMonoMs = monotonicNowMs();
        resumeRecoveryPending = false;
        nextPollAt = now + config.pollIntervalMs;
        log.info('resume recovery snapshot completed');
      } catch (err: unknown) {
        log.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'resume recovery snapshot failed; will retry',
        );
      }
    }

    if (!resumeRecoveryPending && now >= nextPollAt) {
      nextPollAt = now + config.pollIntervalMs;
      if (!governor.shouldPauseBackgroundWork()) {
        // Outage-recovery capture (defect 5): if a full poll interval was
        // missed for longer than the outage threshold — e.g. acquisition or the
        // upstream stalled while the worker stayed alive — more than one page may
        // have arrived. Escalate this poll to snapshot a new crawl-session
        // boundary so the stall window becomes a durable, catch-up-covered gap
        // instead of a silently skipped range.
        const outageMs: number = now - lastPollOkMonoMs;
        log.info('fallback poll triggered');
        if (now >= nextContactSyncAt) await refreshContacts('fallback-timer');
        await triggerFallbackPollWithRecovery(scheduler, lastPollOkMonoMs, now, OUTAGE_CAPTURE_THRESHOLD_MS)
          .then(async (capturedRecoverySession) => {
            if (capturedRecoverySession) {
              log.warn({ outageMs }, 'acquisition outage exceeded threshold; recovery session captured');
            }
            lastPollOkAt = await db.groups.currentEpoch().catch(() => undefined);
            lastPollOkMonoMs = monotonicNowMs();
          })
          .catch(() => undefined);
      }
    }

    if (
      !isStopped() &&
      (governor.shouldProbe() || (now >= nextSessionRefreshAt && !governor.shouldPauseBackgroundWork()))
    ) {
      nextSessionRefreshAt = now + SESSION_REFRESH_INTERVAL_MS;
      try {
        if (governor.shouldProbe()) await governor.executeProbe(verify);
        else await governor.execute('job', verify);
      } catch {
        log.warn({ sessionStatus: governor.sessionStatus }, 'account identity probe failed');
      }
      const sessionStatus = governor.sessionStatus;
      await db.accounts
        .updateSessionStatus(
          effectiveAccountId,
          sessionStatus,
          undefined,
          runtimeAccount.sessionGeneration ?? 0,
        )
        .catch(() => undefined);
      await publisher
        .publishAccountStatus({
          type: 'account-status',
          accountId: effectiveAccountId,
          online: true,
          sessionStatus,
        })
        .catch(() => undefined);
    }
  };

  return {
    runPass,
    lastSuccessfulPollAt: () => lastPollOkAt,
    async stop(): Promise<void> {
      stopped = true;
    },
  };
}
