import type { BrowserContext, Page } from 'playwright';
import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import type { EventPublisher } from '../../event-bus.js';
import type { Logger } from '../../logger.js';
import { errorSummaryLogFields, summarizeError } from '../../utils/error-summary.js';
import { queryPrimaryInfo, WeiboApiError } from '../../weibo/api.js';
import { syncContactGroups } from './accounts.js';
import type { AccountSessionGovernor } from './governor.js';
import { triggerFallbackPollWithRecovery, type LatestScheduler } from './latest-scheduler.js';
import {
  refreshLoginSession,
  refreshSessionViaWeibo,
  syncAccountCookies,
  recoverSessionAfterProbeFailure,
} from './session.js';
import type { RuntimeAccount } from './types.js';
import {
  detectHostSuspendMs,
  HOST_SUSPEND_MIN_DRIFT_MS,
  monotonicNowMs,
  type ClockSample,
} from './work-timing.js';

/** Owns browser-bound periodic work and recovery; the watchdog runs independently. */
export function createAccountMaintenance(options: {
  db: ChatDatabase;
  config: AppConfig;
  context: BrowserContext;
  page: Page;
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
    context: ctx,
    page,
    account: runtimeAccount,
    scheduler,
    governor,
    publisher,
    log,
  }: typeof options = options;
  let stopped: boolean = false;
  const isStopped = (): boolean => stopped || Boolean(options.shouldStop?.());
  let sessionRefreshInFlight: Promise<void> | undefined;
  const effectiveAccountId: string = runtimeAccount.id;
  const SESSION_REFRESH_INTERVAL_MS: number = 20 * 60 * 1000;
  // A stall longer than this (worker alive but not polling) triggers a recovery
  // session capture on the next poll so the window becomes a catch-up-covered gap.
  const OUTAGE_CAPTURE_THRESHOLD_MS: number = Math.max(3 * config.pollIntervalMs, 10 * 60 * 1000);
  let nextPollAt: number = monotonicNowMs() + config.pollIntervalMs;
  let nextContactSyncAt: number = monotonicNowMs() + config.contactSyncIntervalMs;
  let nextSessionRefreshAt: number = 0; // run once immediately after startup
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

  // Browser-bound maintenance stays in the acquisition loop: fallback polling,
  // recovery snapshots, session refresh and probes share the authenticated page.
  // DB-only liveness work (heartbeats, leases and reconcilers) runs separately
  // in the watchdog below, so a blocked browser operation cannot starve it.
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
      await syncAccountCookies(db, ctx, effectiveAccountId).catch(() => undefined);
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
        // browser stalled while the worker stayed alive — more than one page may
        // have arrived. Escalate this poll to snapshot a new crawl-session
        // boundary so the stall window becomes a durable, catch-up-covered gap
        // instead of a silently skipped range.
        const outageMs: number = now - lastPollOkMonoMs;
        log.info('fallback poll triggered');
        await syncAccountCookies(db, ctx, effectiveAccountId).catch(() => undefined);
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

    if (now >= nextSessionRefreshAt) {
      nextSessionRefreshAt = now + SESSION_REFRESH_INTERVAL_MS;
      if (!governor.shouldPauseBackgroundWork() && !sessionRefreshInFlight && !isStopped()) {
        // Run browser session keep-alive on a dedicated background tab so its
        // 25-50 s human-like browsing never blocks interactive 5 s commands or
        // history quanta in the main acquisition loop.
        sessionRefreshInFlight = refreshSessionViaWeibo(
          ctx,
          db,
          effectiveAccountId,
          log,
          SESSION_REFRESH_INTERVAL_MS,
          isStopped,
        )
          .catch(() => undefined)
          .finally(() => {
            sessionRefreshInFlight = undefined;
          });
      }
    }

    if (governor.shouldProbe()) {
      let sessionStatus: typeof governor.sessionStatus = governor.sessionStatus;
      try {
        await governor.executeProbe(() => queryPrimaryInfo(page));
        sessionStatus = governor.sessionStatus;
        log.info({ sessionStatus, breakerState: governor.breakerState }, 'governor auth probe succeeded');
      } catch (error: unknown) {
        sessionStatus = governor.sessionStatus;
        log.warn(
          { err: error instanceof Error ? error.message : String(error), sessionStatus },
          'governor auth probe failed',
        );
        const recovered: boolean = await recoverSessionAfterProbeFailure(governor, error, {
          refreshSession: () => refreshLoginSession(page, config, isStopped),
          syncCookies: () => syncAccountCookies(db, ctx, effectiveAccountId, log),
          queryPrimaryInfo: () => queryPrimaryInfo(page),
        });
        if (recovered) {
          sessionStatus = governor.sessionStatus;
          log.info(
            { sessionStatus, breakerState: governor.breakerState },
            'governor session recovered via login refresh',
          );
        } else {
          // The helper either declined an explicit auth/risk failure or
          // re-opened the breaker after a refresh/profile failure. Publish
          // the governor's current state; never manufacture `active` here.
          sessionStatus = governor.sessionStatus;
          if (
            error instanceof WeiboApiError &&
            error.code === 'malformed' &&
            sessionStatus !== 'needs-login'
          ) {
            log.warn(
              { sessionStatus, breakerState: governor.breakerState },
              'governor session recovery failed; retaining breaker cooldown',
            );
          }
        }
      }
      await db.accounts.updateSessionStatus(effectiveAccountId, sessionStatus).catch(() => undefined);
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
      await sessionRefreshInFlight?.catch(() => undefined);
    },
  };
}
