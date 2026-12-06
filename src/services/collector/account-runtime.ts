import { runPostRead } from './read-post.js';
import { hostname } from 'node:os';
import { attachCollectorMedia, restoreAccount, type GoSession } from '../../weibo/go-session.js';
import { WeiboApiError } from '../../weibo/api.js';
import { consumePush, persistPublication } from './webim-stream.js';
import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import type { EventPublisher } from '../../event-bus.js';
import { childLogger } from '../../logger.js';
import { sleepInterruptibly } from '../../utils/navigation.js';
import { createWeiboGateway } from '../../weibo/gateway.js';
import { scheduleAvatarPrefetch } from '../avatar-prefetch.js';
import { runProfileSyncBatch } from '../profile-scraper.js';
import { syncContactGroups } from './accounts.js';
import { createFairAcquisitionScheduler, type WorkQuantumResult } from './acquisition-scheduler.js';
import { runOneShotCollectionPass, runStartupCollectionPass } from './collection.js';
import { runCommandQuantum, type CommandQuantumContext, type CommandQuantumResult } from './commands.js';
import { createFidWorkQueue, enqueueMissingFidRepairs, type FidWorkQueue } from './fid-queue.js';
import { AccountSessionGovernor, withGovernor } from './governor.js';
import {
  reconcileOpenGapCatchups,
  runHistoryJobQuantum,
  sweepClockSkewedJobs,
  sweepDurationExpiredJobs,
  type ProfileSyncBatchControls,
  type ProfileSyncProgress,
  type HistoryQuantumContext,
} from './history.js';
import { createLatestScheduler } from './latest-scheduler.js';
import { createAccountMaintenance } from './maintenance.js';
import type { ResolvedGroup, RuntimeAccount } from './types.js';
import { monotonicNowMs, WorkTiming } from './work-timing.js';

/** Account lease TTL; renewed on the heartbeat cadence (30 s), so ~4 missed beats free the account. */
const ACCOUNT_LEASE_TTL_SECONDS: number = Number(process.env.ACCOUNT_LEASE_TTL_SEC || 120);
const WATCHDOG_INTERVAL_MS = 30_000 satisfies number;

/** Stable identity of this collector process for account + job leases. */
const WORKER_OWNER: string = `${hostname()}#${process.pid}`;

export interface LeaseRenewalState {
  leaseHeld: boolean;
  lastLeaseOkMonoMs: number;
}

/**
 * Evaluate a lease renewal attempt with a local monotonic TTL fence:
 * a transient DB error keeps the lease only while the local clock is still
 * inside the last confirmed TTL window; exceeding it drops ownership locally
 * so a partitioned worker cannot keep driving the profile after takeover.
 */
export async function renewAccountLeaseWithFence(
  renew: () => Promise<boolean>,
  state: LeaseRenewalState,
  ttlMs: number,
  nowMonoMs = monotonicNowMs(),
): Promise<{ renewed: boolean; expiredLocally: boolean; error?: unknown }> {
  try {
    const ok: boolean = await renew();
    if (ok) {
      state.leaseHeld = true;
      state.lastLeaseOkMonoMs = nowMonoMs;
      return { renewed: true, expiredLocally: false };
    }
    state.leaseHeld = false;
    return { renewed: false, expiredLocally: false };
  } catch (error: unknown) {
    const elapsed: number = nowMonoMs - state.lastLeaseOkMonoMs;
    if (elapsed >= Math.max(1, ttlMs)) {
      state.leaseHeld = false;
      return { renewed: false, expiredLocally: true, error };
    }
    return { renewed: false, expiredLocally: false, error };
  }
}

export interface AccountRuntimeShutdownHandles {
  stopFlags: () => void;
  closeSession?: () => Promise<void>;
  stopMaintenance?: () => Promise<void>;
  watchdogDone?: Promise<void>;
  drainFidQueue?: () => Promise<void>;
  realtimeDone?: Promise<void>;
}

/** Drain bounded attachment reads, then interrupt the outstanding WebIM read and join the loops. */
export async function shutdownAccountRuntimeResources(
  handles: AccountRuntimeShutdownHandles,
): Promise<boolean> {
  handles.stopFlags();
  const drained = await (handles.drainFidQueue?.() ?? Promise.resolve()).then(
    () => true,
    () => false,
  );
  await handles.closeSession?.().catch(() => undefined);
  await Promise.allSettled([
    handles.watchdogDone?.catch(() => undefined),
    handles.stopMaintenance?.().catch(() => undefined),
    handles.realtimeDone?.catch(() => undefined),
  ]);
  return drained;
}

export async function runIndependentWatchdog(options: {
  intervalMs: number;
  shouldStop: () => boolean;
  runPass: () => Promise<void>;
  sleep?: (ms: number, shouldStop: () => boolean) => Promise<unknown>;
}): Promise<void> {
  const sleep: ((ms: number, shouldStop: () => boolean) => Promise<unknown>) | typeof sleepInterruptibly =
    options.sleep ?? sleepInterruptibly;
  while (!options.shouldStop()) {
    await options.runPass();
    await sleep(options.intervalMs, options.shouldStop);
  }
}

export type AccountRunResult =
  | 'collected'
  | 'leased'
  | 'needs-login'
  | 'already-needs-login'
  | 'account-changed'
  | 'interrupted'
  | 'no-groups';
export async function runAccountWorker(
  db: ChatDatabase,
  config: AppConfig,
  publisher: EventPublisher,
  account: RuntimeAccount,
  shouldStop: () => boolean,
  options: { runOnce?: boolean } = {},
): Promise<AccountRunResult> {
  const log: ReturnType<typeof childLogger> = childLogger({ account: account.label || account.id });
  let detachMedia: (() => void) | undefined;
  let generation = account.sessionGeneration ?? 0;
  let session: GoSession | undefined;
  let realtimeDone: Promise<void> | undefined;
  let watchdogDone: Promise<void> | undefined;
  let maintenance:
    | { runPass(): Promise<void>; lastSuccessfulPollAt(): number | undefined; stop(): Promise<void> }
    | undefined;
  let stopWatchdog: boolean = false;
  let stopRealtime: boolean = false;
  let fidQueue: FidWorkQueue | undefined;
  const effectiveAccountId: string = account.id;

  // Share the existing lease key with the old collector across rolling upgrades.
  const leaseKey: string = account.configId;
  if (!(await db.accounts.acquireAccountLease(leaseKey, WORKER_OWNER, ACCOUNT_LEASE_TTL_SECONDS))) {
    log.warn({ leaseKey }, 'account is leased by another collector; skipping this round');
    return 'leased';
  }
  const leaseTtlMs: number = ACCOUNT_LEASE_TTL_SECONDS * 1000;
  const leaseState: LeaseRenewalState = { leaseHeld: true, lastLeaseOkMonoMs: monotonicNowMs() };
  const workerShouldStop = (): boolean =>
    shouldStop() || !leaseState.leaseHeld || Boolean(session?.expired || session?.closed);
  const renewLease = async (phase: string): Promise<boolean> => {
    const outcome: Awaited<ReturnType<typeof renewAccountLeaseWithFence>> = await renewAccountLeaseWithFence(
      () => db.accounts.renewAccountLease(leaseKey, WORKER_OWNER, ACCOUNT_LEASE_TTL_SECONDS),
      leaseState,
      leaseTtlMs,
    );
    if (!leaseState.leaseHeld) {
      log.error(
        {
          leaseKey,
          phase,
          expiredLocally: outcome.expiredLocally,
          err: outcome.error instanceof Error ? outcome.error.message : undefined,
        },
        outcome.expiredLocally
          ? 'account lease renewal failed past local TTL; releasing worker'
          : `account lease lost during ${phase}`,
      );
    } else if (outcome.error) {
      log.warn(
        {
          leaseKey,
          phase,
          err: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
        },
        'account lease renewal error; retaining lease within TTL window',
      );
    }
    return leaseState.leaseHeld;
  };
  // Start renewing immediately: identity verification and the startup snapshot can
  // themselves exceed the account TTL. The pass is upgraded to the full
  // heartbeat/reconciliation watchdog once the authenticated runtime is ready.
  let watchdogPass: () => Promise<void> = async () => {
    await renewLease('startup');
  };
  watchdogDone = runIndependentWatchdog({
    intervalMs: WATCHDOG_INTERVAL_MS,
    shouldStop: () => stopWatchdog || workerShouldStop(),
    runPass: () => watchdogPass(),
  }).catch((err: unknown) => {
    leaseState.leaseHeld = false;
    log.error(
      { err: err instanceof Error ? err.message : String(err) },
      'watchdog loop crashed; releasing account',
    );
  });

  try {
    if ((await db.accounts.getSessionStatus(account.id)) === 'needs-login') return 'already-needs-login';
    const restored = await restoreAccount(db, account.id, account.ownerUserId, {
      leaseKey,
      owner: WORKER_OWNER,
    });
    generation = restored.generation;
    session = restored.session;
    detachMedia = attachCollectorMedia(db, account.id, session);
    const api = session;
    const governor: AccountSessionGovernor = new AccountSessionGovernor({
      mode: config.governorMode,
      burst: config.weiboRateLimit.burst,
      refillIntervalMs: config.weiboRateLimit.intervalMs,
      shouldStop: workerShouldStop,
      onEvent: (event, fields) => log.info(fields, event),
    });
    governor.setSessionStatus('active');
    const runtimeAccount = { ...account, sessionGeneration: generation };
    const profile = restored.primary.profile!;
    const userId = String(profile.id);
    if (
      !(await db.accounts.refreshVerifiedProfile(
        account.id,
        account.ownerUserId,
        userId,
        restored.primary,
        generation,
      ))
    )
      return 'account-changed';
    await syncContactGroups(db, api, runtimeAccount, log, governor);
    try {
      const avatarUrls: string[] = await db.users.listAccountGroupMemberAvatarUrls(effectiveAccountId);
      scheduleAvatarPrefetch(db, effectiveAccountId, avatarUrls);
      log.info({ count: avatarUrls.length }, 'existing group member avatars queued for persistent caching');
    } catch (error: unknown) {
      log.warn(
        { errorType: error instanceof Error ? error.name : typeof error },
        'could not queue existing group member avatars',
      );
    }
    await db.accounts
      .updateSessionStatus(effectiveAccountId, 'active', undefined, generation)
      .catch(() => undefined);
    await publisher.publishAccountStatus({
      type: 'account-status',
      accountId: effectiveAccountId,
      online: true,
      sessionStatus: governor.sessionStatus,
    });
    log.info({ sessionStatus: governor.sessionStatus }, 'session online');

    // Bounded fid-metadata queue — shared across all groups under this account so
    // every batch enqueues work into the same semaphore-guarded consumer.
    fidQueue = createFidWorkQueue(db, api, log, governor);
    const queuedFidRepairs: number = await enqueueMissingFidRepairs(db, effectiveAccountId, fidQueue);
    if (queuedFidRepairs > 0)
      log.info({ queued: queuedFidRepairs }, 'missing fid metadata queued for governed repair');

    // Share one account request budget across latest polls, commands and jobs.
    const baseGateway: ReturnType<typeof createWeiboGateway> = createWeiboGateway(api);
    const latestGateway: ReturnType<typeof withGovernor> = withGovernor(baseGateway, governor, 'latest');
    const commandGateway: ReturnType<typeof withGovernor> = withGovernor(baseGateway, governor, 'command');
    const jobGateway: ReturnType<typeof withGovernor> = withGovernor(baseGateway, governor, 'job');

    const scheduler: ReturnType<typeof createLatestScheduler> = createLatestScheduler(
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
    const groups: ResolvedGroup[] = scheduler.groups();
    log.info({ count: groups.length }, 'tracking groups');
    const collection = {
      db,
      gateway: jobGateway,
      config,
      publisher,
      groups,
      fidQueue,
      log,
      shouldStop: workerShouldStop,
      governor,
    } satisfies Parameters<typeof runStartupCollectionPass>[0];
    if (options.runOnce) {
      if (!groups.length) return 'no-groups';
      await runOneShotCollectionPass(collection, latestGateway);
      return workerShouldStop() ? 'interrupted' : 'collected';
    }
    await runStartupCollectionPass(collection);
    if (!leaseState.leaseHeld) return 'interrupted';

    let realtimeSeenSinceHeartbeat: boolean = false;
    let realtimeHealthy: boolean = false;
    if (config.realtimeEnabled && userId) {
      log.info('starting realtime listener in background');
      const repairGateway = withGovernor(baseGateway, governor, 'latest', { malformedIsTransient: true });
      realtimeDone = consumePush(
        api,
        scheduler,
        governor,
        async (gid, event) => {
          const tracked = await db.groups.getCollectionGroup(account.id, gid, account.ownerUserId);
          if (workerShouldStop()) throw new Error('Account worker stopped before inbox delivery');
          if (!tracked?.tracked) return 'processed';
          const group = { accountId: account.id, id: gid, name: tracked.name };
          return persistPublication(db, publisher, repairGateway, group, fidQueue, event);
        },
        () => stopRealtime || workerShouldStop(),
        () => {
          realtimeSeenSinceHeartbeat = true;
        },
        log,
        db.webimInbox,
        effectiveAccountId,
        {
          onRealtimeHealth: (healthy) => {
            realtimeHealthy = healthy;
          },
        },
      );
    }

    const PROFILE_SYNC_INTERVAL_SECONDS: number = 24 * 60 * 60;
    const activeMaintenance: ReturnType<typeof createAccountMaintenance> = createAccountMaintenance({
      db,
      config,
      verify: () => api.verify(),
      refreshSession: (mode) => api.refresh(mode),
      isRealtimeHealthy: () => realtimeHealthy,
      page: api,
      account: runtimeAccount,
      scheduler,
      governor,
      publisher,
      log,
      shouldStop: workerShouldStop,
    });
    maintenance = activeMaintenance;

    // Independent watchdog (defects 4/5/6): heartbeat, account-lease renewal, and
    // the DB-only reconcilers run on their OWN timer as a separate concurrent task,
    // so a slow/stalled acquisition quantum — a wedged profile sync, a hung upstream
    // op — can never starve the very machinery that detects and repairs it. None of
    // this work uses the upstream session, so it stays live while the main loop is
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
        // dead) or DB is unreachable past TTL, stop driving this account.
        if (!(await renewLease('watchdog'))) {
          return;
        }
        const externalRequests: number = await db.heartbeats
          .consumeExternalRequests(leaseKey)
          .catch((err: unknown) => {
            log.warn(
              { err: err instanceof Error ? err.message : String(err) },
              'external request accounting read failed',
            );
            return 0;
          });
        governor.recordExternalRequests(externalRequests);
        const snapshot: ReturnType<typeof governor.snapshot> = governor.snapshot();
        const touchLastRealtimeAt: boolean = realtimeSeenSinceHeartbeat;
        try {
          await db.heartbeats.upsertHeartbeat({
            workerKey: leaseKey,
            owner: WORKER_OWNER,
            sessionStatus: snapshot.sessionStatus,
            breakerState: snapshot.breakerState,
            touchLastRealtimeAt,
            lastPollOkAt: activeMaintenance.lastSuccessfulPollAt(),
            requestsLastMin: snapshot.requestsLastMin,
            countersJson: { requests: snapshot.counters, ...snapshot.metrics },
          });
          if (touchLastRealtimeAt) realtimeSeenSinceHeartbeat = false;
        } catch (err: unknown) {
          log.warn(
            { err: err instanceof Error ? err.message : String(err) },
            'worker heartbeat write failed',
          );
        }
        await db.accounts
          .updateSessionStatus(effectiveAccountId, snapshot.sessionStatus, undefined, generation)
          .catch(() => undefined);

        // Duration-budget backstop: finalize any running job whose deadline
        // elapsed while it was paused (e.g. an open breaker stopped the quantum
        // that would normally enforce it). Breaker-independent by construction.
        try {
          const swept: Awaited<ReturnType<typeof sweepDurationExpiredJobs>> = await sweepDurationExpiredJobs(
            db,
            publisher,
            effectiveAccountId,
          );
          if (swept.length > 0) {
            log.info(
              { jobIds: swept.map((job) => job.id) },
              'history jobs finalized by duration budget (swept)',
            );
          }
        } catch (err: unknown) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'duration-budget sweep failed');
        }

        // Clock-anomaly backstop: repair active jobs stamped under a wrong host
        // clock (future created/started/next-run, far-future leases).
        try {
          const repaired: Awaited<ReturnType<typeof sweepClockSkewedJobs>> = await sweepClockSkewedJobs(
            db,
            publisher,
            effectiveAccountId,
          );
          if (repaired.length > 0) {
            log.warn(
              { jobIds: repaired.map((job) => job.id) },
              'history jobs repaired after clock anomaly (swept)',
            );
          }
        } catch (err: unknown) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'clock-skew sweep failed');
        }

        // Continuous gap→job invariant (defects 3/5): every open crawl-session
        // gap without an active catch-up job gets one requeued. This is what
        // heals a gap after a source-exhausted / failed / never-requeued
        // catch-up, independent of startup gap discovery.
        try {
          const requeued: Awaited<ReturnType<typeof reconcileOpenGapCatchups>> =
            await reconcileOpenGapCatchups(db, publisher, effectiveAccountId, config.queryCount, log);
          if (requeued.length > 0) {
            log.warn({ jobIds: requeued.map((job) => job.id) }, 'open gaps requeued by reconciler');
          }
        } catch (err: unknown) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'gap reconciler failed');
        }
      } catch (err: unknown) {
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
          api,
          effectiveAccountId,
          { id: group.id, name: group.name },
          batch,
          governor,
          controls,
        ),
    } satisfies HistoryQuantumContext;
    const commandCtx = {
      db,
      gateway: commandGateway,
      account: runtimeAccount,
      fidQueue,
      owner: WORKER_OWNER,
      log,
      defaultCount: config.queryCount,
      governor,
    } satisfies CommandQuantumContext;
    const quantumFailure =
      (message: string): ((error: unknown) => WorkQuantumResult) =>
      (error: unknown): WorkQuantumResult => {
        log.warn({ err: error instanceof Error ? error.message : String(error) }, message);
        return 'idle';
      };
    let preferPost: boolean = false;
    const readPost = (): Promise<'processed' | 'idle'> =>
      runPostRead(db.postReads, api, effectiveAccountId, runtimeAccount.ownerUserId, governor);
    const readCommand = (): Promise<CommandQuantumResult> => runCommandQuantum(commandCtx);
    const acquisitionScheduler: ReturnType<typeof createFairAcquisitionScheduler> =
      createFairAcquisitionScheduler(governor, {
        runCanceling: () =>
          runHistoryJobQuantum({ ...historyCtx, onlyCanceling: true }).catch(
            quantumFailure('history cancellation quantum error'),
          ),
        runCommand: async () => {
          const [first, second]: [() => Promise<'processed' | 'idle'>, () => Promise<CommandQuantumResult>] =
            preferPost ? ([readPost, readCommand] as const) : ([readCommand, readPost] as const);
          preferPost = !preferPost;
          return (await first().catch(quantumFailure('command quantum error'))) === 'processed'
            ? 'processed'
            : second().catch(quantumFailure('command quantum error'));
        },
        runHistory: () => runHistoryJobQuantum(historyCtx).catch(quantumFailure('history quantum error')),
      });
    while (!workerShouldStop()) {
      const quantum: WorkQuantumResult = await acquisitionScheduler.runTick();
      if (workerShouldStop()) break;

      const maintenanceTiming: WorkTiming = new WorkTiming(
        log.child({ accountId: effectiveAccountId, workKind: 'maintenance' }),
      );
      try {
        await maintenanceTiming.measure('maintenance', activeMaintenance.runPass);
      } finally {
        maintenanceTiming.finish('returned', 5000);
      }
      await sleepInterruptibly(quantum === 'processed' ? 200 : 1000, workerShouldStop);
    }
    return 'interrupted';
  } catch (error) {
    if (error instanceof WeiboApiError && error.code === 'auth' && (!session || session.expired)) {
      if (leaseState.leaseHeld)
        await db.accounts.updateSessionStatus(effectiveAccountId, 'needs-login', undefined, generation);
      log.warn('微博会话失效，请在账户管理中重新扫码');
      return 'needs-login';
    }
    if (error instanceof WeiboApiError && leaseState.leaseHeld)
      await db.accounts.updateSessionStatus(effectiveAccountId, 'degraded', undefined, generation);
    throw error;
  } finally {
    const drained = await shutdownAccountRuntimeResources({
      stopFlags: () => {
        stopRealtime = true;
        stopWatchdog = true;
      },
      closeSession: session ? () => session!.close() : undefined,
      stopMaintenance: maintenance ? () => maintenance!.stop() : undefined,
      watchdogDone,
      drainFidQueue: fidQueue ? () => fidQueue!.drain() : undefined,
      realtimeDone,
    });
    detachMedia?.();
    if (session?.expired && leaseState.leaseHeld)
      await db.accounts.updateSessionStatus(effectiveAccountId, 'needs-login', undefined, generation);
    await publisher
      .publishAccountStatus({ type: 'account-status', accountId: effectiveAccountId, online: false })
      .catch(() => undefined);
    if (leaseState.leaseHeld)
      await db.accounts.releaseAccountLease(leaseKey, WORKER_OWNER).catch(() => undefined);
    log.info('session offline');
    if (!drained && options.runOnce)
      throw new Error('Attachment enrichment incomplete; repair queued on next account run');
  }
}
