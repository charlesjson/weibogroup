import { hostname } from 'node:os';
import { performance } from 'node:perf_hooks';
import type { BrowserContext, Page } from 'playwright';
import { loadConfig, type AppConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { createEventPublisher, type EventPublisher } from '../event-bus.js';
import { childLogger, rootLogger, type Logger } from '../logger.js';
import { sleepInterruptibly } from '../utils/navigation.js';
import { databaseLogTarget } from '../utils/connection-string.js';
import { errorSummaryLogFields, summarizeError } from '../utils/error-summary.js';
import { WeiboApiError, queryPrimaryInfo } from '../weibo/api.js';
import { launchWeiboContext } from '../weibo/browser.js';
import { createPageWeiboGateway, type WeiboGateway } from '../weibo/gateway.js';
import { runProfileSyncBatch } from './profile-scraper.js';
import { restoreStagedAccountProfile } from './account-profile.js';
import { loadRuntimeAccounts, syncContactGroups } from './collector/accounts.js';
import { runCommandQuantum } from './collector/commands.js';
import { createFidWorkQueue, enqueueMissingFidRepairs, type FidWorkQueue } from './collector/fid-queue.js';
import { AccountSessionGovernor, withGovernor, type SessionRecoveryToken } from './collector/governor.js';
import {
  initSessionAndQueueGapFills,
  reconcileOpenGapCatchups,
  runHistoryJobQuantum,
  sweepClockSkewedJobs,
  sweepDurationExpiredJobs,
  type ProfileSyncBatchControls,
  type ProfileSyncProgress,
} from './collector/history.js';
import {
  createLatestScheduler,
  triggerFallbackPollWithRecovery,
} from './collector/latest-scheduler.js';
import { runOnboardingLoop } from './collector/onboarding.js';
import { recordRealtimeFailure, runRealtimeWorker } from './collector/realtime-worker.js';
import { pollLatest } from './collector/messages.js';
import {
  refreshLoginSession,
  refreshSessionViaWeibo,
  syncAccountCookies,
  syncAccountProfile,
  waitForLogin,
} from './collector/session.js';
import { createAccountSupervisor } from './collector/supervisor.js';
import type { ResolvedGroup, RuntimeAccount } from './collector/types.js';
import { isRecord } from '../utils/helpers.js';
import { scheduleAvatarPrefetch } from './avatar-prefetch.js';
import { WorkTiming } from './collector/work-timing.js';

/** Account lease TTL; renewed on the heartbeat cadence (30 s), so ~4 missed beats free the account. */
const ACCOUNT_LEASE_TTL_SECONDS = Number(process.env.ACCOUNT_LEASE_TTL_SEC || 120);
const WATCHDOG_INTERVAL_MS = 30_000;

/** Stable identity of this collector process for account + job leases. */
const WORKER_OWNER = `${hostname()}#${process.pid}`;

/** Ignore small wall-clock corrections; a real laptop sleep is much larger. */
const HOST_SUSPEND_MIN_DRIFT_MS = Number(process.env.HOST_SUSPEND_MIN_DRIFT_MS || 120_000);

function monotonicNowMs(): number {
  return performance.now();
}

export interface ClockSample {
  wallMs: number;
  monotonicMs: number;
}

/**
 * Linux's monotonic clock pauses across system suspend while wall time keeps
 * advancing. Comparing the two consecutive elapsed durations distinguishes a
 * host sleep from an ordinary slow/blocked event-loop tick.
 */
export function detectHostSuspendMs(
  previous: ClockSample,
  current: ClockSample,
  minDriftMs = HOST_SUSPEND_MIN_DRIFT_MS,
): number | undefined {
  const wallElapsed = current.wallMs - previous.wallMs;
  const monotonicElapsed = current.monotonicMs - previous.monotonicMs;
  if (wallElapsed < 0 || monotonicElapsed < 0) return undefined;
  const suspendMs = wallElapsed - monotonicElapsed;
  return suspendMs >= Math.max(1, minDriftMs) ? suspendMs : undefined;
}

type WorkQuantumResult = 'processed' | 'idle';

export async function runFairAcquisitionTick(
  governor: AccountSessionGovernor,
  callbacks: {
    runCanceling: () => Promise<WorkQuantumResult>;
    runCommand: () => Promise<WorkQuantumResult>;
    runHistory: () => Promise<WorkQuantumResult>;
  },
): Promise<WorkQuantumResult> {
  const canceling = await callbacks.runCanceling();
  if (canceling === 'processed') return canceling;
  if (governor.shouldPauseBackgroundWork()) return 'idle';
  const command = await callbacks.runCommand();
  if (command === 'processed') return command;
  return callbacks.runHistory();
}

export async function runIndependentWatchdog(options: {
  intervalMs: number;
  shouldStop: () => boolean;
  runPass: () => Promise<void>;
  sleep?: (ms: number, shouldStop: () => boolean) => Promise<unknown>;
}): Promise<void> {
  const sleep = options.sleep ?? sleepInterruptibly;
  while (!options.shouldStop()) {
    await options.runPass();
    await sleep(options.intervalMs, options.shouldStop);
  }
}

export interface SessionProbeRecoveryActions {
  /** Re-run the browser navigation used by headless startup login recovery. */
  refreshSession: () => Promise<void>;
  /** Persist the browser context cookies after the refresh navigation. */
  syncCookies: () => Promise<void>;
  /** Query and validate the authenticated primary profile. */
  queryPrimaryInfo: () => Promise<unknown>;
}

function hasAuthenticatedPrimaryProfile(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.profile)) return false;
  return value.profile.id != null;
}

/**
 * Recover an inconclusive runtime session probe using the startup browser
 * refresh flow.  Only a Weibo `malformed` probe is eligible: explicit auth or
 * risk-control responses stay latched in their existing governor state.
 *
 * The governor is reopened when any refresh/cookie/profile step fails.  This
 * preserves the normal cooldown boundary and prevents maintenance from
 * navigating once per second while the session is still unhealthy.
 */
export async function recoverSessionAfterProbeFailure(
  governor: AccountSessionGovernor,
  error: unknown,
  actions: SessionProbeRecoveryActions,
): Promise<boolean> {
  if (!(error instanceof WeiboApiError) || error.code !== 'malformed' || governor.sessionStatus === 'needs-login') {
    return false;
  }

  // The probe has moved the breaker to half-open.  Close that race before
  // touching the browser: callers sharing the governor must stay paused until
  // the refreshed cookies and profile have been validated.
  const recoveryToken: SessionRecoveryToken | undefined = governor.beginSessionRecovery();
  // A malformed probe is recoverable only at the enforce-mode half-open
  // boundary.  If another caller already owns/changed that boundary, do not
  // touch the browser or mutate its governor state.
  if (recoveryToken === undefined) return false;
  try {
    await actions.refreshSession();
    await actions.syncCookies();
    const primary = await actions.queryPrimaryInfo();
    if (!hasAuthenticatedPrimaryProfile(primary)) {
      throw new Error('session recovery profile probe did not return an authenticated profile');
    }
  } catch {
    governor.recordProbeRecoveryFailure(recoveryToken);
    return false;
  }

  return governor.recoverSession(recoveryToken);
}

async function runAccountWorker(
  db: ChatDatabase,
  config: AppConfig,
  publisher: EventPublisher,
  account: RuntimeAccount,
  shouldStop: () => boolean,
  options: { runOnce?: boolean } = {},
): Promise<void> {
  const log = childLogger({ account: account.label || account.id });
  let context: BrowserContext | undefined;
  let realtimePage: Page | undefined;
  let realtimeDone: Promise<void> | undefined;
  let watchdogDone: Promise<void> | undefined;
  let stopWatchdog = false;
  let stopRealtime = false;
  let fidQueue: FidWorkQueue | undefined;
  let effectiveAccountId = account.id;

  // Exclusive ownership before touching the browser profile (F1): a second
  // collector process — or a not-yet-dead predecessor during a rolling deploy —
  // must skip the account instead of corrupting its Chromium profile or
  // double-crawling. Keyed on configId because account.id mutates after login.
  const leaseKey = account.configId;
  if (!await db.accounts.acquireAccountLease(leaseKey, WORKER_OWNER, ACCOUNT_LEASE_TTL_SECONDS)) {
    log.warn({ leaseKey }, 'account is leased by another collector; skipping this round');
    return;
  }
  let leaseHeld = true;
  // Start renewing immediately: browser launch/login and the startup snapshot can
  // themselves exceed the account TTL. The pass is upgraded to the full
  // heartbeat/reconciliation watchdog once the authenticated runtime is ready.
  let watchdogPass: () => Promise<void> = async () => {
    leaseHeld = await db.accounts.renewAccountLease(leaseKey, WORKER_OWNER, ACCOUNT_LEASE_TTL_SECONDS)
      .catch(() => leaseHeld);
    if (!leaseHeld) log.error({ leaseKey }, 'account lease lost during startup');
  };
  watchdogDone = runIndependentWatchdog({
    intervalMs: WATCHDOG_INTERVAL_MS,
    shouldStop: () => stopWatchdog || shouldStop() || !leaseHeld,
    runPass: () => watchdogPass(),
  }).catch((err: unknown) => {
    leaseHeld = false;
    log.error({ err: err instanceof Error ? err.message : String(err) }, 'watchdog loop crashed; releasing account');
  });

  try {
    if (await restoreStagedAccountProfile(account.profileDir, config.profilesRootDir).catch((error: unknown) => {
      log.warn({ err: error instanceof Error ? error.message : String(error) }, 'staged account profile recovery failed');
      return false;
    })) {
      log.warn('restored an account profile left staged by an interrupted purge');
    }
    context = await launchWeiboContext(config, account.profileDir, log, { terminateProfileLockOwner: true });
    const ctx = context; // stable non-null ref for use inside closures (runMaintenance)
    const page = ctx.pages()[0] || await ctx.newPage();
    log.info('waiting for login');
    await waitForLogin(page, config);
    if (!leaseHeld) throw new Error('account lease lost while waiting for login');
    log.info('login confirmed');
    await syncAccountCookies(db, context, account.id, log);
    const governor = new AccountSessionGovernor({
      mode: config.governorMode,
      burst: config.weiboRateLimit.burst,
      refillIntervalMs: config.weiboRateLimit.intervalMs,
      onEvent: (event, fields) => log.info(fields, event),
    });
    governor.setSessionStatus('active');
    const userId = await governor.execute('job', () => syncAccountProfile(db, page, account, log));
    if (userId && userId !== effectiveAccountId) {
      log.info({ oldId: effectiveAccountId, newId: userId }, 'account id updated from profile');
      await db.accounts.renameAccount(effectiveAccountId, userId);
      effectiveAccountId = userId;
    }
    const runtimeAccount = effectiveAccountId === account.id ? account : { ...account, id: effectiveAccountId };
    await syncContactGroups(db, page, runtimeAccount, log, governor);
    try {
      const avatarUrls = await db.users.listAccountGroupMemberAvatarUrls(effectiveAccountId);
      scheduleAvatarPrefetch(db, effectiveAccountId, avatarUrls);
      log.info({ count: avatarUrls.length }, 'existing group member avatars queued for persistent caching');
    } catch (error) {
      log.warn({ errorType: error instanceof Error ? error.name : typeof error }, 'could not queue existing group member avatars');
    }
    await db.accounts.updateSessionStatus(effectiveAccountId, 'active').catch(() => undefined);
    await publisher.publishAccountStatus({ type: 'account-status', accountId: effectiveAccountId, online: true, sessionStatus: governor.sessionStatus });
    log.info({ sessionStatus: governor.sessionStatus }, 'session online');

    // Bounded fid-metadata queue — shared across all groups under this account so
    // every batch enqueues work into the same semaphore-guarded consumer.
    fidQueue = createFidWorkQueue(db, page, log, governor);
    const queuedFidRepairs = await enqueueMissingFidRepairs(db, effectiveAccountId, fidQueue);
    if (queuedFidRepairs > 0) log.info({ queued: queuedFidRepairs }, 'missing fid metadata queued for governed repair');

    // Crawler logic talks to Weibo through this narrow gateway, not the raw page.
    // The governor wraps the gateway in observe mode in Phase 2, recording
    // outcomes without changing request timing.
    const baseGateway = createPageWeiboGateway(page);
    const latestGateway = withGovernor(baseGateway, governor, 'latest');
    const commandGateway = withGovernor(baseGateway, governor, 'command');
    const jobGateway = withGovernor(baseGateway, governor, 'job');

    const scheduler = createLatestScheduler(db, page, latestGateway, config, publisher, fidQueue, runtimeAccount, log, governor);
    await scheduler.refreshGroups();
    const groups = scheduler.groups();
    log.info({ count: groups.length }, 'tracking groups');
    await runStartupCollectionPass({
      db,
      gateway: jobGateway,
      config,
      publisher,
      groups,
      fidQueue,
      log,
      shouldStop: () => shouldStop() || !leaseHeld,
      governor,
    });
    if (!leaseHeld) return;

    if (options.runOnce) {
      await runLatestPollPass({ db, gateway: latestGateway, config, publisher, groups, fidQueue, log, shouldStop, governor });
      return;
    }

    let realtimeSeenSinceHeartbeat = false;
    if (config.realtimeEnabled && userId) {
      log.info('starting realtime listener in background');
      realtimePage = await context.newPage();
      const activeRealtimePage = realtimePage;
      realtimeDone = runRealtimeWorker(
        activeRealtimePage,
        config,
        userId,
        scheduler,
        () => stopRealtime || shouldStop(),
        log,
        () => {
          realtimeSeenSinceHeartbeat = true;
        },
        (error) => recordRealtimeFailure(governor, error),
      );
    }

    const PROFILE_SYNC_INTERVAL_SECONDS = 24 * 60 * 60;
    const SESSION_REFRESH_INTERVAL_MS = 20 * 60 * 1000;
    // A stall longer than this (worker alive but not polling) triggers a recovery
    // session capture on the next poll so the window becomes a catch-up-covered gap.
    const OUTAGE_CAPTURE_THRESHOLD_MS = Math.max(3 * config.pollIntervalMs, 10 * 60 * 1000);
    let nextPollAt = monotonicNowMs() + config.pollIntervalMs;
    let nextContactSyncAt = monotonicNowMs() + config.contactSyncIntervalMs;
    let nextSessionRefreshAt = 0; // run once immediately after startup
    let lastPollOkAt: number | undefined;
    let lastPollOkMonoMs = monotonicNowMs();
    let previousClockSample: ClockSample = { wallMs: Date.now(), monotonicMs: monotonicNowMs() };
    let resumeRecoveryPending = false;

    const refreshContacts = async (reason: string): Promise<void> => {
      try {
        await syncContactGroups(db, page, runtimeAccount, log, governor);
        nextContactSyncAt = monotonicNowMs() + config.contactSyncIntervalMs;
      } catch (error) {
        // Retry a failed contact refresh after one minute rather than on every
        // 15-second message poll, which would turn an upstream outage into a loop.
        nextContactSyncAt = monotonicNowMs() + Math.min(config.contactSyncIntervalMs, 60_000);
        log.warn({ reason, ...errorSummaryLogFields(summarizeError(error)) }, 'contact group sync failed; scheduled retry');
      }
    };

    // Browser-bound maintenance stays in the acquisition loop: fallback polling,
    // recovery snapshots, session refresh and probes share the authenticated page.
    // DB-only liveness work (heartbeats, leases and reconcilers) runs separately
    // in the watchdog below, so a blocked browser operation cannot starve it.
    const runMaintenance = async (): Promise<void> => {
      const now = monotonicNowMs();
      const clockSample = { wallMs: Date.now(), monotonicMs: now };
      const suspendedMs = detectHostSuspendMs(previousClockSample, clockSample);
      const wallStepMs = clockSample.wallMs - previousClockSample.wallMs;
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
        } catch (err) {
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
          const outageMs = now - lastPollOkMonoMs;
          log.info('fallback poll triggered');
          await syncAccountCookies(db, ctx, effectiveAccountId).catch(() => undefined);
          if (now >= nextContactSyncAt) await refreshContacts('fallback-timer');
          await triggerFallbackPollWithRecovery(
            scheduler,
            lastPollOkMonoMs,
            now,
            OUTAGE_CAPTURE_THRESHOLD_MS,
          )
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
        if (!governor.shouldPauseBackgroundWork()) {
          await governor.execute(
            'job',
            () => refreshSessionViaWeibo(ctx, db, effectiveAccountId, log, SESSION_REFRESH_INTERVAL_MS),
          ).catch(() => undefined);
        }
      }

      if (governor.shouldProbe()) {
        let sessionStatus = governor.sessionStatus;
        try {
          await governor.executeProbe(() => queryPrimaryInfo(page));
          sessionStatus = governor.sessionStatus;
          log.info({ sessionStatus, breakerState: governor.breakerState }, 'governor auth probe succeeded');
        } catch (error) {
          sessionStatus = governor.sessionStatus;
          log.warn(
            { err: error instanceof Error ? error.message : String(error), sessionStatus },
            'governor auth probe failed',
          );
          const recovered = await recoverSessionAfterProbeFailure(governor, error, {
            refreshSession: () => refreshLoginSession(page, config),
            syncCookies: () => syncAccountCookies(db, ctx, effectiveAccountId, log),
            queryPrimaryInfo: () => queryPrimaryInfo(page),
          });
          if (recovered) {
            sessionStatus = governor.sessionStatus;
            log.info({ sessionStatus, breakerState: governor.breakerState }, 'governor session recovered via login refresh');
          } else {
            // The helper either declined an explicit auth/risk failure or
            // re-opened the breaker after a refresh/profile failure. Publish
            // the governor's current state; never manufacture `active` here.
            sessionStatus = governor.sessionStatus;
            if (error instanceof WeiboApiError && error.code === 'malformed' && sessionStatus !== 'needs-login') {
              log.warn(
                { sessionStatus, breakerState: governor.breakerState },
                'governor session recovery failed; retaining breaker cooldown',
              );
            }
          }
        }
        await db.accounts.updateSessionStatus(effectiveAccountId, sessionStatus).catch(() => undefined);
        await publisher.publishAccountStatus({
          type: 'account-status',
          accountId: effectiveAccountId,
          online: true,
          sessionStatus,
        }).catch(() => undefined);
      }

    };

    // Independent watchdog (defects 4/5/6): heartbeat, account-lease renewal, and
    // the DB-only reconcilers run on their OWN timer as a separate concurrent task,
    // so a slow/stalled acquisition quantum — a wedged profile sync, a hung browser
    // op — can never starve the very machinery that detects and repairs it. None of
    // this work touches the browser page, so it stays live while the main loop is
    // blocked on Weibo I/O.
    const runWatchdogPass = async (): Promise<void> => {
      try {
        await publisher.publishAccountStatus({
          type: 'account-status',
          accountId: effectiveAccountId,
          online: true,
          sessionStatus: governor.sessionStatus,
        }).catch(() => undefined);
        // Renew the account lease. If another process stole it (we were presumed
        // dead), stop driving this account — the main loop sees leaseHeld=false.
        leaseHeld = await db.accounts.renewAccountLease(leaseKey, WORKER_OWNER, ACCOUNT_LEASE_TTL_SECONDS)
          .catch(() => leaseHeld);
        if (!leaseHeld) {
          log.error({ leaseKey }, 'account lease lost; stopping worker');
          return;
        }
        const externalRequests = await db.heartbeats.consumeExternalRequests(leaseKey)
          .catch((err: unknown) => {
            log.warn({ err: err instanceof Error ? err.message : String(err) }, 'external request accounting read failed');
            return 0;
          });
        governor.recordExternalRequests(externalRequests);
        const snapshot = governor.snapshot();
        const touchLastRealtimeAt = realtimeSeenSinceHeartbeat;
        try {
          await db.heartbeats.upsertHeartbeat({
            workerKey: leaseKey,
            owner: WORKER_OWNER,
            sessionStatus: snapshot.sessionStatus,
            breakerState: snapshot.breakerState,
            touchLastRealtimeAt,
            lastPollOkAt,
            requestsLastMin: snapshot.requestsLastMin,
            countersJson: { requests: snapshot.counters, ...snapshot.metrics },
          });
          if (touchLastRealtimeAt) realtimeSeenSinceHeartbeat = false;
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'worker heartbeat write failed');
        }
        await db.accounts.updateSessionStatus(effectiveAccountId, snapshot.sessionStatus).catch(() => undefined);

        // Duration-budget backstop: finalize any running job whose deadline
        // elapsed while it was paused (e.g. an open breaker stopped the quantum
        // that would normally enforce it). Breaker-independent by construction.
        try {
          const swept = await sweepDurationExpiredJobs(db, publisher, effectiveAccountId);
          if (swept.length > 0) {
            log.info({ jobIds: swept.map((job) => job.id) }, 'history jobs finalized by duration budget (swept)');
          }
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'duration-budget sweep failed');
        }

        // Clock-anomaly backstop: repair active jobs stamped under a wrong host
        // clock (future created/started/next-run, far-future leases).
        try {
          const repaired = await sweepClockSkewedJobs(db, publisher, effectiveAccountId);
          if (repaired.length > 0) {
            log.warn({ jobIds: repaired.map((job) => job.id) }, 'history jobs repaired after clock anomaly (swept)');
          }
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'clock-skew sweep failed');
        }

        // Continuous gap→job invariant (defects 3/5): every open crawl-session
        // gap without an active catch-up job gets one requeued. This is what
        // heals a gap after a source-exhausted / failed / never-requeued
        // catch-up, independent of startup gap discovery.
        try {
          const requeued = await reconcileOpenGapCatchups(db, publisher, effectiveAccountId, config.queryCount, log);
          if (requeued.length > 0) {
            log.warn({ jobIds: requeued.map((job) => job.id) }, 'open gaps requeued by reconciler');
          }
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'gap reconciler failed');
        }
      } catch (err) {
        log.warn({ err: err instanceof Error ? err.message : String(err) }, 'watchdog pass failed');
      }
    };
    watchdogPass = runWatchdogPass;

    // Flat fair scheduler: one history page quantum, one maintenance pass, short
    // sleep. History pacing lives in the job queue (next_run_at), not in worker
    // sleeps, so every concern gets a timely turn regardless of backfill depth.
    const historyCtx = {
      db,
      gateway: jobGateway,
      publisher,
      account: runtimeAccount,
      fidQueue,
      owner: WORKER_OWNER,
      log,
      governor,
      catchupIntervalMsRange: config.catchupIntervalMsRange,
      profileSyncIntervalSeconds: PROFILE_SYNC_INTERVAL_SECONDS,
      profileSync: (group: ResolvedGroup, batch: ProfileSyncProgress, controls: ProfileSyncBatchControls) =>
        runProfileSyncBatch(
          db,
          page,
          effectiveAccountId,
          { id: group.id, name: group.name },
          batch,
          governor,
          controls,
        ),
    };
    const commandCtx = {
      db,
      gateway: commandGateway,
      account: runtimeAccount,
      fidQueue,
      owner: WORKER_OWNER,
      log,
      defaultCount: config.queryCount,
      governor,
    };
    while (!shouldStop() && leaseHeld) {
      const quantum = await runFairAcquisitionTick(governor, {
        runCanceling: () => runHistoryJobQuantum({ ...historyCtx, onlyCanceling: true }).catch((error: unknown) => {
          const msg = error instanceof Error ? error.message : String(error);
          log.warn({ err: msg }, 'history cancellation quantum error');
          return 'idle' as const;
        }),
        runCommand: () => runCommandQuantum(commandCtx).catch((error: unknown) => {
          const msg = error instanceof Error ? error.message : String(error);
          log.warn({ err: msg }, 'command quantum error');
          return 'idle' as const;
        }),
        runHistory: () => runHistoryJobQuantum(historyCtx).catch((error: unknown) => {
            const msg = error instanceof Error ? error.message : String(error);
            log.warn({ err: msg }, 'history quantum error');
            return 'idle' as const;
        }),
      });
      if (shouldStop()) break;

      const maintenanceTiming = new WorkTiming(log.child({ accountId: effectiveAccountId, workKind: 'maintenance' }));
      try {
        await maintenanceTiming.measure('maintenance', runMaintenance);
      } finally {
        maintenanceTiming.finish('returned', 5000);
      }
      await sleepInterruptibly(quantum === 'processed' ? 200 : 1000, shouldStop);
    }
  } finally {
    stopRealtime = true;
    stopWatchdog = true;
    await watchdogDone?.catch(() => undefined);
    await fidQueue?.drain();
    await realtimeDone?.catch(() => undefined);
    await realtimePage?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await publisher.publishAccountStatus({ type: 'account-status', accountId: effectiveAccountId, online: false }).catch(() => undefined);
    if (leaseHeld) await db.accounts.releaseAccountLease(leaseKey, WORKER_OWNER).catch(() => undefined);
    log.info('session offline');
  }
}

interface CollectionPassContext {
  db: ChatDatabase;
  gateway: WeiboGateway;
  config: AppConfig;
  publisher: EventPublisher;
  groups: ResolvedGroup[];
  fidQueue: FidWorkQueue;
  log: Logger;
  shouldStop?: () => boolean;
  governor?: AccountSessionGovernor;
}

export async function runStartupCollectionPass(ctx: CollectionPassContext): Promise<void> {
  for (const group of ctx.groups) {
    if (ctx.shouldStop?.()) return;
    const gLog = ctx.log.child({ group: group.name });
    await initSessionAndQueueGapFills(ctx.db, ctx.gateway, ctx.config, ctx.publisher, group, ctx.fidQueue, gLog, ctx.governor);
    if (ctx.config.historyScrollPages > 0 && !await ctx.db.groups.hasCompletedInitialBackfillJob(group.accountId, group.id)) {
      const job = await ctx.db.groups.enqueueInitialBackfillJob(group.accountId, group.id, {
        requestCount: ctx.config.queryCount,
        requestedPages: ctx.config.historyScrollPages,
      });
      gLog.info({ jobId: job.id, pages: job.requestedPages }, 'initial-backfill job queued');
    }
    const profileJob = await ctx.db.groups.enqueueProfileSyncJob(group.accountId, group.id);
    gLog.info({ jobId: profileJob.id }, 'profile-sync job queued');
  }
}

export async function runLatestPollPass(ctx: CollectionPassContext): Promise<void> {
  for (const group of ctx.groups) {
    if (ctx.shouldStop?.()) return;
    const gLog = ctx.log.child({ group: group.name });
    await pollLatest(ctx.db, ctx.gateway, ctx.config, ctx.publisher, group, 'once', ctx.fidQueue, gLog, ctx.governor);
  }
}

export async function runOneShotCollectionPass(ctx: CollectionPassContext): Promise<void> {
  await runStartupCollectionPass(ctx);
  await runLatestPollPass(ctx);
}

export async function startCollector(argv = process.argv.slice(2)): Promise<void> {
  const once = argv.includes('--once');
  const noHistory = argv.includes('--no-history');
  const headed = argv.includes('--headed') || argv.includes('--debug-browser');
  const headless = argv.includes('--headless');
  const config = loadConfig();
  if (noHistory) rootLogger.warn('--no-history is deprecated and is now a no-op; startup deferred work is queued as crawl jobs.');
  if (once) config.realtimeEnabled = false;
  if (headed && headless) throw new Error('Use only one of --headed or --headless.');
  if (headed) config.headless = false;
  if (headless) config.headless = true;

  rootLogger.info({ db: databaseLogTarget(config.databaseUrl), headless: config.headless, realtime: config.realtimeEnabled }, 'collector starting');
  const db = await ChatDatabase.open(config.databaseUrl);
  const publisher = await createEventPublisher(config, (message) => rootLogger.info({ msg: message }, 'event-bus'));
  let shuttingDown = false;
  let shutdownTimer: NodeJS.Timeout | undefined;
  const stop = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    rootLogger.info({ signal }, 'collector received shutdown signal');
    shutdownTimer = setTimeout(() => {
      rootLogger.warn({ signal }, 'collector shutdown timed out; exiting');
      process.exit(0);
    }, Number(process.env.SHUTDOWN_TIMEOUT_MS || 25_000));
    shutdownTimer.unref();
  };
  const onSigint = () => stop('SIGINT');
  const onSigterm = () => stop('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  try {
    if (once) {
      // One-shot mode keeps the simple sequential path: no supervisor, no onboarding.
      const accounts = await loadRuntimeAccounts(db);
      if (!accounts.length) {
        rootLogger.warn('No enabled accounts found in the database; nothing to collect in --once mode.');
        return;
      }
      for (const account of accounts) {
        if (shuttingDown) break;
        await runAccountWorker(db, config, publisher, account, () => shuttingDown, { runOnce: true });
      }
      return;
    }

    // Persistent mode: a supervisor keeps one crash-recovery worker per enabled
    // account and reconciles against the DB, so accounts added via onboarding or
    // toggled in the UI start/stop with no process restart.
    const supervisor = createAccountSupervisor({
      desired: () => loadRuntimeAccounts(db),
      runWorker: (account, shouldStop) => runAccountWorker(db, config, publisher, account, shouldStop),
      globalShouldStop: () => shuttingDown,
      log: rootLogger,
    });

    await supervisor.reconcile();

    // Drive browser-based account onboarding (QR / SMS) requested from the viewer.
    const onboardingDone = runOnboardingLoop(
      db,
      config,
      () => supervisor.reconcile(),
      () => shuttingDown,
    ).catch((err: unknown) => rootLogger.error({ err: err instanceof Error ? err.message : String(err) }, 'onboarding loop crashed'));

    // Periodically reconcile so UI enable/disable is picked up without a restart.
    while (!shuttingDown) {
      await sleepInterruptibly(15_000, () => shuttingDown);
      await supervisor.reconcile();
    }

    await supervisor.stopAll();
    await onboardingDone;
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    if (shutdownTimer) clearTimeout(shutdownTimer);
    await publisher.close().catch(() => undefined);
    await db.close();
  }
}
