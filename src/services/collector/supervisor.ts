import type { Logger } from '../../logger.js';
import { sleepInterruptibly } from '../../utils/navigation.js';
import type { RuntimeAccount } from './types.js';

export interface AccountSupervisor {
  /** Start/stop workers so the running set matches the current enabled accounts. */
  reconcile(): Promise<void>;
  /** Signal every worker to stop and wait for them to drain. */
  stopAll(): Promise<void>;
  /** IDs with a live worker (for diagnostics). */
  running(): string[];
}

interface WorkerHandle {
  removed: boolean;
  done: Promise<void>;
}

/**
 * Owns the set of per-account collector workers and keeps it in sync with the
 * database. Replaces the old one-shot `Promise.all(accounts.map(...))`: accounts
 * added by onboarding (or re-enabled in the UI) get a worker with no restart,
 * and disabled accounts have their worker stopped.
 */
export function createAccountSupervisor(opts: {
  desired: () => Promise<RuntimeAccount[]>;
  runWorker: (account: RuntimeAccount, shouldStop: () => boolean) => Promise<void>;
  globalShouldStop: () => boolean;
  restartDelayMs?: number;
  log: Logger;
}): AccountSupervisor {
  const { desired, runWorker, globalShouldStop, log } = opts;
  const restartDelayMs = opts.restartDelayMs ?? 5000;
  const workers = new Map<string, WorkerHandle>();

  function start(account: RuntimeAccount): void {
    const handle: WorkerHandle = { removed: false, done: Promise.resolve() };
    workers.set(account.id, handle);
    const shouldStop = () => globalShouldStop() || handle.removed;

    handle.done = (async () => {
      // Per-account crash-recovery loop: restart after a delay unless the account
      // was removed (disabled) or the whole collector is shutting down.
      while (!shouldStop()) {
        try {
          await runWorker(account, shouldStop);
          return;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
          const causeMsg = cause instanceof Error ? cause.message : cause != null ? String(cause) : undefined;
          log.error({ account: account.id, err: msg, cause: causeMsg }, 'account worker crashed — restarting');
          if (!shouldStop()) await sleepInterruptibly(restartDelayMs, shouldStop);
        }
      }
    })().finally(() => {
      // Only forget the handle if it is still the one we started (avoid clobbering
      // a restart that a concurrent reconcile may have created).
      if (workers.get(account.id) === handle) workers.delete(account.id);
    });
  }

  async function reconcile(): Promise<void> {
    if (globalShouldStop()) return;
    let accounts: RuntimeAccount[];
    try {
      accounts = await desired();
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, 'supervisor reconcile failed to load accounts');
      return;
    }
    const wanted = new Set(accounts.map((a) => a.id));

    for (const account of accounts) {
      if (!workers.has(account.id)) {
        log.info({ account: account.id }, 'supervisor starting account worker');
        start(account);
      }
    }
    for (const [id, handle] of workers) {
      if (!wanted.has(id) && !handle.removed) {
        log.info({ account: id }, 'supervisor stopping account worker (no longer enabled)');
        handle.removed = true;
      }
    }
  }

  async function stopAll(): Promise<void> {
    for (const handle of workers.values()) handle.removed = true;
    await Promise.all([...workers.values()].map((h) => h.done.catch(() => undefined)));
  }

  return { reconcile, stopAll, running: () => [...workers.keys()] };
}
