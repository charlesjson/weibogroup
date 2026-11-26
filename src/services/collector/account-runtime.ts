import { runPostRead } from './read-post.js';
import { hostname } from 'node:os';
import type { BrowserContext, Page } from 'playwright';
import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import type { EventPublisher } from '../../event-bus.js';
import { childLogger } from '../../logger.js';
import { sleepInterruptibly } from '../../utils/navigation.js';
import { launchWeiboContext } from '../../weibo/browser.js';
import { createPageWeiboGateway } from '../../weibo/gateway.js';
import { restoreStagedAccountProfile } from '../account-profile.js';
import { scheduleAvatarPrefetch } from '../avatar-prefetch.js';
import { runProfileSyncBatch } from '../profile-scraper.js';
import { syncContactGroups } from './accounts.js';
import { createFairAcquisitionScheduler, type WorkQuantumResult } from './acquisition-scheduler.js';
import { runOneShotCollectionPass, runStartupCollectionPass } from './collection.js';
import { runCommandQuantum } from './commands.js';
import { createFidWorkQueue, enqueueMissingFidRepairs, type FidWorkQueue } from './fid-queue.js';
import { AccountSessionGovernor, withGovernor } from './governor.js';
import {
  reconcileOpenGapCatchups,
  runHistoryJobQuantum,
  sweepClockSkewedJobs,
  sweepDurationExpiredJobs,
  type ProfileSyncBatchControls,
  type ProfileSyncProgress,
} from './history.js';
import { createLatestScheduler } from './latest-scheduler.js';
import { createAccountMaintenance } from './maintenance.js';
import { recordRealtimeFailure, runRealtimeWorker } from './realtime-worker.js';
import { syncAccountCookies, syncAccountProfile, waitForLogin } from './session.js';
import type { ResolvedGroup, RuntimeAccount } from './types.js';
import { WorkTiming } from './work-timing.js';

/** Account lease TTL; renewed on the heartbeat cadence (30 s), so ~4 missed beats free the account. */
const ACCOUNT_LEASE_TTL_SECONDS = Number(process.env.ACCOUNT_LEASE_TTL_SEC || 120);
const WATCHDOG_INTERVAL_MS = 30_000;

/** Stable identity of this collector process for account + job leases. */
const WORKER_OWNER = `${hostname()}#${process.pid}`;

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

export async function runAccountWorker(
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
  if (!(await db.accounts.acquireAccountLease(leaseKey, WORKER_OWNER, ACCOUNT_LEASE_TTL_SECONDS))) {
    log.warn({ leaseKey }, 'account is leased by another collector; skipping this round');
    return;
  }
  let leaseHeld = true;
  // Start renewing immediately: browser launch/login and the startup snapshot can
  // themselves exceed the account TTL. The pass is upgraded to the full
  // heartbeat/reconciliation watchdog once the authenticated runtime is ready.
  let watchdogPass: () => Promise<void> = async () => {
    leaseHeld = await db.accounts
      .renewAccountLease(leaseKey, WORKER_OWNER, ACCOUNT_LEASE_TTL_SECONDS)
      .catch(() => leaseHeld);
    if (!leaseHeld) log.error({ leaseKey }, 'account lease lost during startup');
  };
  watchdogDone = runIndependentWatchdog({
    intervalMs: WATCHDOG_INTERVAL_MS,
    shouldStop: () => stopWatchdog || shouldStop() || !leaseHeld,
    runPass: () => watchdogPass(),
  }).catch((err: unknown) => {
    leaseHeld = false;
    log.error(
      { err: err instanceof Error ? err.message : String(err) },
      'watchdog loop crashed; releasing account',
    );
  });

  try {
    if (
      await restoreStagedAccountProfile(account.profileDir, config.profilesRootDir).catch(
        (error: unknown) => {
          log.warn(
            { err: error instanceof Error ? error.message : String(error) },
            'staged account profile recovery failed',
          );
          return false;
        },
      )
    ) {
      log.warn('restored an account profile left staged by an interrupted purge');
    }
    context = await launchWeiboContext(config, account.profileDir, log, { terminateProfileLockOwner: true });
    const ctx = context;
    const page = ctx.pages()[0] || (await ctx.newPage());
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
    const runtimeAccount =
      effectiveAccountId === account.id ? account : { ...account, id: effectiveAccountId };
    await syncContactGroups(db, page, runtimeAccount, log, governor);
    try {
      const avatarUrls = await db.users.listAccountGroupMemberAvatarUrls(effectiveAccountId);
      scheduleAvatarPrefetch(db, effectiveAccountId, avatarUrls);
      log.info({ count: avatarUrls.length }, 'existing group member avatars queued for persistent caching');
    } catch (error) {
      log.warn(
        { errorType: error instanceof Error ? error.name : typeof error },
        'could not queue existing group member avatars',
      );
    }
    await db.accounts.updateSessionStatus(effectiveAccountId, 'active').catch(() => undefined);
    await publisher.publishAccountStatus({
      type: 'account-status',
      accountId: effectiveAccountId,
      online: true,
      sessionStatus: governor.sessionStatus,
    });
    log.info({ sessionStatus: governor.sessionStatus }, 'session online');

    // Bounded fid-metadata queue — shared across all groups under this account so
    // every batch enqueues work into the same semaphore-guarded consumer.
    fidQueue = createFidWorkQueue(db, page, log, governor);
    const queuedFidRepairs = await enqueueMissingFidRepairs(db, effectiveAccountId, fidQueue);
    if (queuedFidRepairs > 0)
      log.info({ queued: queuedFidRepairs }, 'missing fid metadata queued for governed repair');

    // Share one account request budget across latest polls, commands and jobs.
    const baseGateway = createPageWeiboGateway(page);
    const latestGateway = withGovernor(baseGateway, governor, 'latest');
    const commandGateway = withGovernor(baseGateway, governor, 'command');
    const jobGateway = withGovernor(baseGateway, governor, 'job');

    const scheduler = createLatestScheduler(
      db,
      latestGateway,
      config,
      publisher,
      fidQueue,
      runtimeAccount.id,
      log,
      governor,
    );
    await scheduler.refreshGroups();
    const groups = scheduler.groups();
    log.info({ count: groups.length }, 'tracking groups');
    const collection = {
      db,
      gateway: jobGateway,
      config,
      publisher,
      groups,
      fidQueue,
      log,
      shouldStop: () => shouldStop() || !leaseHeld,
      governor,
    };
    if (options.runOnce) {
      await runOneShotCollectionPass(collection, latestGateway);
      return;
    }
    await runStartupCollectionPass(collection);
    if (!leaseHeld) return;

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
    const maintenance = createAccountMaintenance({
      db,
      config,
      context: ctx,
      page,
      account: runtimeAccount,
      scheduler,
      governor,
      publisher,
      log,
    });

    // Independent watchdog (defects 4/5/6): heartbeat, account-lease renewal, and
    // the DB-only reconcilers run on their OWN timer as a separate concurrent task,
    // so a slow/stalled acquisition quantum — a wedged profile sync, a hung browser
    // op — can never starve the very machinery that detects and repairs it. None of
    // this work touches the browser page, so it stays live while the main loop is
    // blocked on Weibo I/O.
    const runWatchdogPass = async (): Promise<void> => {
      try {
        await publisher
          .publishAccountStatus({
            type: 'account-status',
            accountId: effectiveAccountId,
            online: true,
            sessionStatus: governor.sessionStatus,
          })
          .catch(() => undefined);
        // Renew the account lease. If another process stole it (we were presumed
        // dead), stop driving this account — the main loop sees leaseHeld=false.
        leaseHeld = await db.accounts
          .renewAccountLease(leaseKey, WORKER_OWNER, ACCOUNT_LEASE_TTL_SECONDS)
          .catch(() => leaseHeld);
        if (!leaseHeld) {
          log.error({ leaseKey }, 'account lease lost; stopping worker');
          return;
        }
        const externalRequests = await db.heartbeats
          .consumeExternalRequests(leaseKey)
          .catch((err: unknown) => {
            log.warn(
              { err: err instanceof Error ? err.message : String(err) },
              'external request accounting read failed',
            );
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
            lastPollOkAt: maintenance.lastSuccessfulPollAt(),
            requestsLastMin: snapshot.requestsLastMin,
            countersJson: { requests: snapshot.counters, ...snapshot.metrics },
          });
          if (touchLastRealtimeAt) realtimeSeenSinceHeartbeat = false;
        } catch (err) {
          log.warn(
            { err: err instanceof Error ? err.message : String(err) },
            'worker heartbeat write failed',
          );
        }
        await db.accounts
          .updateSessionStatus(effectiveAccountId, snapshot.sessionStatus)
          .catch(() => undefined);

        // Duration-budget backstop: finalize any running job whose deadline
        // elapsed while it was paused (e.g. an open breaker stopped the quantum
        // that would normally enforce it). Breaker-independent by construction.
        try {
          const swept = await sweepDurationExpiredJobs(db, publisher, effectiveAccountId);
          if (swept.length > 0) {
            log.info(
              { jobIds: swept.map((job) => job.id) },
              'history jobs finalized by duration budget (swept)',
            );
          }
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'duration-budget sweep failed');
        }

        // Clock-anomaly backstop: repair active jobs stamped under a wrong host
        // clock (future created/started/next-run, far-future leases).
        try {
          const repaired = await sweepClockSkewedJobs(db, publisher, effectiveAccountId);
          if (repaired.length > 0) {
            log.warn(
              { jobIds: repaired.map((job) => job.id) },
              'history jobs repaired after clock anomaly (swept)',
            );
          }
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'clock-skew sweep failed');
        }

        // Continuous gap→job invariant (defects 3/5): every open crawl-session
        // gap without an active catch-up job gets one requeued. This is what
        // heals a gap after a source-exhausted / failed / never-requeued
        // catch-up, independent of startup gap discovery.
        try {
          const requeued = await reconcileOpenGapCatchups(
            db,
            publisher,
            effectiveAccountId,
            config.queryCount,
            log,
          );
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
    const quantumFailure =
      (message: string) =>
      (error: unknown): WorkQuantumResult => {
        log.warn({ err: error instanceof Error ? error.message : String(error) }, message);
        return 'idle';
      };
    let preferPost = false;
    const readPost = () =>
      runPostRead(db.postReads, ctx, effectiveAccountId, runtimeAccount.ownerUserId, governor);
    const readCommand = () => runCommandQuantum(commandCtx);
    const acquisitionScheduler = createFairAcquisitionScheduler(governor, {
      runCanceling: () =>
        runHistoryJobQuantum({ ...historyCtx, onlyCanceling: true }).catch(
          quantumFailure('history cancellation quantum error'),
        ),
      runCommand: async () => {
        const [first, second] = preferPost
          ? ([readPost, readCommand] as const)
          : ([readCommand, readPost] as const);
        preferPost = !preferPost;
        return (await first().catch(quantumFailure('command quantum error'))) === 'processed'
          ? 'processed'
          : second().catch(quantumFailure('command quantum error'));
      },
      runHistory: () => runHistoryJobQuantum(historyCtx).catch(quantumFailure('history quantum error')),
    });
    while (!shouldStop() && leaseHeld) {
      const quantum = await acquisitionScheduler.runTick();
      if (shouldStop()) break;

      const maintenanceTiming = new WorkTiming(
        log.child({ accountId: effectiveAccountId, workKind: 'maintenance' }),
      );
      try {
        await maintenanceTiming.measure('maintenance', maintenance.runPass);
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
    await publisher
      .publishAccountStatus({ type: 'account-status', accountId: effectiveAccountId, online: false })
      .catch(() => undefined);
    if (leaseHeld) await db.accounts.releaseAccountLease(leaseKey, WORKER_OWNER).catch(() => undefined);
    log.info('session offline');
  }
}
