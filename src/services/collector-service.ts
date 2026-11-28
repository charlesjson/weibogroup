import { startQuoteRepairs } from './collector/quote-repair-loop.js';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { createEventPublisher } from '../event-bus.js';
import { rootLogger } from '../logger.js';
import { sleepInterruptibly } from '../utils/navigation.js';
import { databaseLogTarget } from '../utils/connection-string.js';
import { loadRuntimeAccounts } from './collector/accounts.js';
import { runAccountWorker } from './collector/account-runtime.js';
import { runOnboardingLoop } from './collector/onboarding.js';
import { createAccountSupervisor } from './collector/supervisor.js';
import { drainAvatarPrefetch } from './avatar-prefetch.js';

export async function startCollector(argv = process.argv.slice(2)): Promise<void> {
  const once = argv.includes('--once');
  const noHistory = argv.includes('--no-history');
  const headed = argv.includes('--headed') || argv.includes('--debug-browser');
  const headless = argv.includes('--headless');
  const config = loadConfig();
  if (noHistory)
    rootLogger.warn(
      '--no-history is deprecated and is now a no-op; startup deferred work is queued as crawl jobs.',
    );
  if (once) config.realtimeEnabled = false;
  if (headed && headless) throw new Error('Use only one of --headed or --headless.');
  if (headed) config.headless = false;
  if (headless) config.headless = true;

  rootLogger.info(
    {
      db: databaseLogTarget(config.databaseUrl),
      headless: config.headless,
      realtime: config.realtimeEnabled,
    },
    'collector starting',
  );
  const db = await ChatDatabase.open(config.databaseUrl);
  const publisher = await createEventPublisher(config, (message) =>
    rootLogger.info({ msg: message }, 'event-bus'),
  );
  let shuttingDown = false;
  let shutdownTimer: NodeJS.Timeout | undefined;
  const stop = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    rootLogger.info({ signal }, 'collector received shutdown signal');
    shutdownTimer = setTimeout(
      () => {
        rootLogger.warn({ signal }, 'collector shutdown timed out; exiting');
        process.exit(0);
      },
      Number(process.env.SHUTDOWN_TIMEOUT_MS || 25_000),
    );
    shutdownTimer.unref();
  };
  const onSigint = () => stop('SIGINT');
  const onSigterm = () => stop('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  const stopRepairs = once ? undefined : startQuoteRepairs(db);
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
    ).catch((err: unknown) =>
      rootLogger.error({ err: err instanceof Error ? err.message : String(err) }, 'onboarding loop crashed'),
    );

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
    await stopRepairs?.();
    await drainAvatarPrefetch(db).catch(() => undefined);
    await publisher.close().catch(() => undefined);
    await db.close();
  }
}
