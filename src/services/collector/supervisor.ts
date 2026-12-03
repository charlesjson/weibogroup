import type { Logger } from '../../logger.js';
import { sleepInterruptibly } from '../../utils/navigation.js';
import { errorSummaryLogFields, summarizeError } from '../../utils/error-summary.js';
import { WeiboApiError } from '../../weibo/api.js';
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
  generation: number;
  removed: boolean;
  done: Promise<void>;
}

/**
 * Owns the set of per-account collector workers and keeps it in sync with the
 * database. Replaces the old one-shot `Promise.all(accounts.map(...))`: accounts
 * added by onboarding (or re-enabled in the UI) get a worker with no restart,
 * and disabled accounts have their worker stopped.
 */
export function workerRestartDelay(error: unknown, attempts: number, baseMs: number): number {
  const upstreamPause =
    error instanceof WeiboApiError && ['permission', 'rate-limit', 'risk-control'].includes(error.code);
  return Math.min(300_000, Math.max(baseMs, upstreamPause ? 60_000 : 0) * 2 ** Math.min(6, attempts));
}

export function createAccountSupervisor(opts: {
  desired: () => Promise<RuntimeAccount[]>;
  runWorker: (account: RuntimeAccount, shouldStop: () => boolean) => Promise<unknown>;
  globalShouldStop: () => boolean;
  restartDelayMs?: number;
  log: Logger;
}): AccountSupervisor {
  const { desired, runWorker, globalShouldStop, log }: typeof opts = opts;
  const restartDelayMs: number = opts.restartDelayMs ?? 5000;
  const workers = new Map<string, WorkerHandle>();

  function start(account: RuntimeAccount): void {
    // Key on the immutable configId, NOT account.id: runAccountWorker mutates
    // account.id in place once it resolves the real Weibo UID after login. Keying
    // on the mutable id orphaned the map entry (the finally cleanup looked it up
    // under the new id) and let the next reconcile spawn a duplicate worker for
    // the same profile (P0-3).
    const key: string = account.configId;
    const handle: WorkerHandle = {
      generation: account.sessionGeneration ?? 0,
      removed: false,
      done: Promise.resolve(),
    };
    workers.set(key, handle);
    const shouldStop = (): boolean => globalShouldStop() || handle.removed;

    handle.done = (async () => {
      // Per-account crash-recovery loop: restart after a delay unless the account
      // was removed (disabled) or the whole collector is shutting down.
      let attempts = 0;
      while (!shouldStop()) {
        try {
          await runWorker(account, shouldStop);
          return;
        } catch (error: unknown) {
          log.error(
            { account: account.id, ...errorSummaryLogFields(summarizeError(error)) },
            'account worker crashed — restarting',
          );
          if (!shouldStop())
            await sleepInterruptibly(workerRestartDelay(error, attempts++, restartDelayMs), shouldStop);
        }
      }
    })().finally(() => {
      // Only forget the handle if it is still the one we started (avoid clobbering
      // a restart that a concurrent reconcile may have created).
      if (workers.get(key) === handle) workers.delete(key);
    });
  }

  async function reconcile(): Promise<void> {
    if (globalShouldStop()) return;
    let accounts: RuntimeAccount[];
    try {
      accounts = await desired();
    } catch (err: unknown) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'supervisor reconcile failed to load accounts',
      );
      return;
    }
    const wanted: Set<string> = new Set(accounts.map((a) => a.configId));

    for (const account of accounts) {
      const old = workers.get(account.configId);
      if (old && old.generation !== (account.sessionGeneration ?? 0)) {
        old.removed = true;
        await old.done;
      }
      if (!workers.has(account.configId) && !globalShouldStop()) {
        log.info({ account: account.id, key: account.configId }, 'supervisor starting account worker');
        start(account);
      }
    }
    for (const [key, handle] of workers) {
      if (!wanted.has(key) && !handle.removed) {
        log.info({ key }, 'supervisor stopping account worker (no longer enabled)');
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
