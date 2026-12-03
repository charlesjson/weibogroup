import { startQuoteRepairs } from './collector/quote-repair-loop.js';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { createEventPublisher } from '../event-bus.js';
import { rootLogger } from '../logger.js';
import { sleepInterruptibly } from '../utils/navigation.js';
import { databaseLogTarget } from '../utils/connection-string.js';
import { loadRuntimeAccounts } from './collector/accounts.js';
import { runAccountWorker, type AccountRunResult } from './collector/account-runtime.js';
import { runOnboardingLoop } from './collector/onboarding.js';
import { createAccountSupervisor } from './collector/supervisor.js';
import { drainAvatarPrefetch } from './avatar-prefetch.js';

export interface OneShotResult {
  accountId: string;
  outcome: AccountRunResult | 'failed';
}
export function oneShotExitCode(results: OneShotResult[]): number {
  if (results.some((r) => r.outcome === 'failed' || r.outcome === 'needs-login')) return 1;
  if (!results.length || results.some((r) => r.outcome !== 'collected')) return 2;
  return 0;
}
export async function startCollector(argv = process.argv.slice(2)): Promise<void | OneShotResult[]> {
  const once: boolean = argv.includes('--once');
  const noHistory: boolean = argv.includes('--no-history');
  const config: ReturnType<typeof loadConfig> = loadConfig();
  if (noHistory)
    rootLogger.warn(
      '--no-history is deprecated and is now a no-op; startup deferred work is queued as crawl jobs.',
    );
  if (once) config.realtimeEnabled = false;
  if (argv.includes('--headed') || argv.includes('--debug-browser'))
    rootLogger.warn('Collector uses the Go API. Use account management for QR login.');

  rootLogger.info(
    {
      db: databaseLogTarget(config.databaseUrl),
      transport: 'go-api',
      realtime: config.realtimeEnabled,
    },
    'collector starting',
  );
  const db: ChatDatabase = await ChatDatabase.open(config.databaseUrl);
  const publisher: Awaited<ReturnType<typeof createEventPublisher>> = await createEventPublisher(
    config,
    (message) => rootLogger.info({ msg: message }, 'event-bus'),
  );
  let shuttingDown: boolean = false;
  let shutdownTimer: NodeJS.Timeout | undefined;
  const stop = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    rootLogger.info({ signal }, 'collector received shutdown signal');
    shutdownTimer = setTimeout(
      () => {
        rootLogger.warn({ signal }, 'collector shutdown timed out; exiting');
        process.exit(once ? 2 : 0);
      },
      Number(process.env.SHUTDOWN_TIMEOUT_MS || 25_000),
    );
    shutdownTimer.unref();
  };
  const onSigint = (): void => stop('SIGINT');
  const onSigterm = (): void => stop('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  const stopRepairs: (() => Promise<void>) | undefined = once ? undefined : startQuoteRepairs(db);
  try {
    if (once) {
      // One-shot mode keeps the simple sequential path: no supervisor, no onboarding.
      const accounts: Awaited<ReturnType<typeof loadRuntimeAccounts>> = await loadRuntimeAccounts(db, false);
      if (!accounts.length) {
        rootLogger.warn('No enabled accounts found in the database; nothing to collect in --once mode.');
        return [];
      }
      const results: OneShotResult[] = [];
      for (const account of accounts) {
        let outcome: OneShotResult['outcome'];
        try {
          outcome = shuttingDown
            ? 'interrupted'
            : await runAccountWorker(db, config, publisher, account, () => shuttingDown, { runOnce: true });
        } catch (error) {
          outcome = 'failed';
          rootLogger.warn(
            { accountId: account.id, errorType: error instanceof Error ? error.name : 'unknown' },
            'one-shot account failed',
          );
        }
        rootLogger.info({ accountId: account.id, outcome }, 'one-shot account result');
        results.push({ accountId: account.id, outcome });
      }
      return results;
    }

    // Persistent mode: a supervisor keeps one crash-recovery worker per enabled
    // account and reconciles against the DB, so accounts added via onboarding or
    // toggled in the UI start/stop with no process restart.
    const supervisor: ReturnType<typeof createAccountSupervisor> = createAccountSupervisor({
      desired: () => loadRuntimeAccounts(db),
      runWorker: (account, shouldStop) => runAccountWorker(db, config, publisher, account, shouldStop),
      globalShouldStop: () => shuttingDown,
      log: rootLogger,
    });

    await supervisor.reconcile();

    // Drive owner-scoped QR onboarding requested from the viewer.
    const onboardingDone: Promise<void> = runOnboardingLoop(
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
