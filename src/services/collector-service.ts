import { hostname } from 'node:os';
import type { BrowserContext, Page } from 'playwright';
import { loadConfig, type AppConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { createEventPublisher, type EventPublisher } from '../event-bus.js';
import { childLogger, rootLogger } from '../logger.js';
import { sleepInterruptibly } from '../utils/navigation.js';
import { launchWeiboContext } from '../weibo/browser.js';
import { createPageWeiboGateway } from '../weibo/gateway.js';
import { runGroupProfileSync } from './profile-scraper.js';
import { loadRuntimeAccounts, syncContactGroups } from './collector/accounts.js';
import { createFidWorkQueue, type FidWorkQueue } from './collector/fid-queue.js';
import { crawlHistory, initSessionAndQueueGapFills, runHistoryJobQuantum } from './collector/history.js';
import { createLatestScheduler } from './collector/latest-scheduler.js';
import { runOnboardingLoop } from './collector/onboarding.js';
import { runRealtimeWorker } from './collector/realtime-worker.js';
import { refreshSessionViaWeibo, syncAccountCookies, syncAccountProfile, waitForLogin } from './collector/session.js';
import { createAccountSupervisor } from './collector/supervisor.js';
import type { RuntimeAccount } from './collector/types.js';

/** Account lease TTL; renewed on the heartbeat cadence (30 s), so ~4 missed beats free the account. */
const ACCOUNT_LEASE_TTL_SECONDS = Number(process.env.ACCOUNT_LEASE_TTL_SEC || 120);

/** Stable identity of this collector process for account + job leases. */
const WORKER_OWNER = `${hostname()}#${process.pid}`;

async function runAccountWorker(
  db: ChatDatabase,
  config: AppConfig,
  publisher: EventPublisher,
  account: RuntimeAccount,
  shouldStop: () => boolean,
): Promise<void> {
  const log = childLogger({ account: account.label || account.id });
  let context: BrowserContext | undefined;
  let realtimePage: Page | undefined;
  let realtimeDone: Promise<void> | undefined;
  let stopRealtime = false;
  let fidQueue: FidWorkQueue | undefined;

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

  try {
    context = await launchWeiboContext(config, account.profileDir, log);
    const ctx = context; // stable non-null ref for use inside closures (runMaintenance)
    const page = ctx.pages()[0] || await ctx.newPage();
    log.info('waiting for login');
    await waitForLogin(page, config);
    log.info('login confirmed');
    await syncAccountCookies(db, context, account.id, log);
    const userId = await syncAccountProfile(db, page, account, log);
    if (userId && userId !== account.id) {
      log.info({ oldId: account.id, newId: userId }, 'account id updated from profile');
      await db.accounts.renameAccount(account.id, userId);
      account.id = userId;
    }
    await syncContactGroups(db, page, account, log);
    await publisher.publishAccountStatus({ type: 'account-status', accountId: account.id, online: true });
    log.info('session online');

    // Bounded fid-metadata queue — shared across all groups under this account so
    // every batch enqueues work into the same semaphore-guarded consumer.
    fidQueue = createFidWorkQueue(db, page, log);

    // Crawler logic talks to Weibo through this narrow gateway, not the raw page.
    const gateway = createPageWeiboGateway(page);

    const scheduler = createLatestScheduler(db, page, gateway, config, publisher, fidQueue, account, log);
    await scheduler.refreshGroups();
    const groups = scheduler.groups();
    log.info({ count: groups.length }, 'tracking groups');

    // initSession first: creates session row and queues gap-fill jobs before crawlHistory
    // modifies session_oldest, so findGaps() sees the correct cursor (oldest1) at queue time.
    for (const group of groups) {
      if (shouldStop()) return;
      const gLog = log.child({ group: group.name });
      await initSessionAndQueueGapFills(db, gateway, config, publisher, group, fidQueue, gLog);
    }
    for (const group of groups) {
      if (shouldStop()) return;
      const gLog = log.child({ group: group.name });
      await crawlHistory(db, gateway, config, group, fidQueue, gLog);
    }

    // Initial member profile sync (runs once at startup, non-blocking for polling loop)
    for (const group of groups) {
      await runGroupProfileSync(db, page, account.id, { id: group.id, name: group.name }).catch(
        (err) => log.warn({ group: group.name, err: err instanceof Error ? err.message : String(err) }, 'profile sync failed'),
      );
    }

    if (config.realtimeEnabled && userId) {
      log.info('starting realtime listener in background');
      realtimePage = await context.newPage();
      const activeRealtimePage = realtimePage;
      realtimeDone = runRealtimeWorker(activeRealtimePage, config, userId, scheduler, () => stopRealtime || shouldStop(), log);
    }

    const PROFILE_SYNC_INTERVAL_MS = 60 * 60 * 1000;
    const HEARTBEAT_INTERVAL_MS = 30_000;
    const SESSION_REFRESH_INTERVAL_MS = 20 * 60 * 1000;
    let nextPollAt = Date.now() + config.pollIntervalMs;
    let nextProfileSyncAt = Date.now() + PROFILE_SYNC_INTERVAL_MS;
    let nextHeartbeatAt = Date.now() + HEARTBEAT_INTERVAL_MS;
    let nextSessionRefreshAt = 0; // run once immediately after startup

    // Account maintenance runs on wall-clock timers. The account loop below
    // alternates one history-job page quantum with one maintenance pass, so a
    // long backfill can never starve heartbeats, fallback polling, session
    // refresh, or profile sync (P0-2, now structural). Each branch fires only
    // when its timer is due, so calling this every loop tick is cheap.
    const runMaintenance = async (): Promise<void> => {
      const now = Date.now();
      if (now >= nextPollAt) {
        nextPollAt = now + config.pollIntervalMs;
        log.info('fallback poll triggered');
        await syncAccountCookies(db, ctx, account.id).catch(() => undefined);
        await syncContactGroups(db, page, account, log).catch(() => undefined);
        await scheduler.triggerAll('fallback-timer').catch(() => undefined);
      }

      if (now >= nextHeartbeatAt) {
        nextHeartbeatAt = now + HEARTBEAT_INTERVAL_MS;
        await publisher.publishAccountStatus({ type: 'account-status', accountId: account.id, online: true }).catch(() => undefined);
        // Renew the account lease on the heartbeat cadence. If another process
        // stole it (we were presumed dead), stop driving this account.
        leaseHeld = await db.accounts.renewAccountLease(leaseKey, WORKER_OWNER, ACCOUNT_LEASE_TTL_SECONDS)
          .catch(() => leaseHeld);
        if (!leaseHeld) log.error({ leaseKey }, 'account lease lost; stopping worker');
      }

      if (now >= nextSessionRefreshAt) {
        nextSessionRefreshAt = now + SESSION_REFRESH_INTERVAL_MS;
        await refreshSessionViaWeibo(ctx, db, account.id, log, SESSION_REFRESH_INTERVAL_MS).catch(() => undefined);
      }

      if (now >= nextProfileSyncAt) {
        nextProfileSyncAt = now + PROFILE_SYNC_INTERVAL_MS;
        log.info('periodic profile sync triggered');
        const currentGroups = scheduler.groups();
        for (const group of currentGroups) {
          await runGroupProfileSync(db, page, account.id, { id: group.id, name: group.name }).catch(
            (err) => log.warn({ group: group.name, err: err instanceof Error ? err.message : String(err) }, 'profile sync failed'),
          );
          if (shouldStop()) break;
        }
      }
    };

    // Flat fair scheduler: one history page quantum, one maintenance pass, short
    // sleep. History pacing lives in the job queue (next_run_at), not in worker
    // sleeps, so every concern gets a timely turn regardless of backfill depth.
    const historyCtx = {
      db, gateway, publisher, account, fidQueue, owner: WORKER_OWNER, log,
    };
    while (!shouldStop() && leaseHeld) {
      const quantum = await runHistoryJobQuantum(historyCtx).catch((error) => {
        const msg = error instanceof Error ? error.message : String(error);
        log.warn({ err: msg }, 'history quantum error');
        return 'idle' as const;
      });
      if (shouldStop()) break;

      await runMaintenance();
      await sleepInterruptibly(quantum === 'processed' ? 200 : 1000, shouldStop);
    }
  } finally {
    stopRealtime = true;
    await fidQueue?.drain();
    await realtimeDone?.catch(() => undefined);
    await realtimePage?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await publisher.publishAccountStatus({ type: 'account-status', accountId: account.id, online: false }).catch(() => undefined);
    if (leaseHeld) await db.accounts.releaseAccountLease(leaseKey, WORKER_OWNER).catch(() => undefined);
    log.info('session offline');
  }
}

export async function startCollector(argv = process.argv.slice(2)): Promise<void> {
  const once = argv.includes('--once');
  const noHistory = argv.includes('--no-history');
  const headed = argv.includes('--headed') || argv.includes('--debug-browser');
  const headless = argv.includes('--headless');
  const config = loadConfig();
  if (noHistory) config.historyScrollPages = 0;
  if (once) config.realtimeEnabled = false;
  if (headed && headless) throw new Error('Use only one of --headed or --headless.');
  if (headed) config.headless = false;
  if (headless) config.headless = true;

  rootLogger.info({ db: config.databaseUrl, headless: config.headless, realtime: config.realtimeEnabled }, 'collector starting');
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
      const accounts = await loadRuntimeAccounts(db, config, { seed: true });
      if (!accounts.length) {
        rootLogger.warn('No enabled accounts configured; nothing to collect in --once mode.');
        return;
      }
      for (const account of accounts) await runAccountWorker(db, config, publisher, account, () => true);
      return;
    }

    // Persistent mode: a supervisor keeps one crash-recovery worker per enabled
    // account and reconciles against the DB, so accounts added via onboarding or
    // toggled in the UI start/stop with no process restart. YAML accounts are
    // seeded exactly once here; the reconcile tick reads the DB only, so a UI
    // "disable" can never be clobbered by config re-seeding (F-SEED).
    await loadRuntimeAccounts(db, config, { seed: true });
    const supervisor = createAccountSupervisor({
      desired: () => loadRuntimeAccounts(db, config),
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
    ).catch((err) => rootLogger.error({ err: err instanceof Error ? err.message : String(err) }, 'onboarding loop crashed'));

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
