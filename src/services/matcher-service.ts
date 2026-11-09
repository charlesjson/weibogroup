import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { processAlertEvent } from '../notify/match-event.js';
import { performance } from 'node:perf_hooks';
import { databaseLogTarget } from '../utils/connection-string.js';

const CACHE_TTL_MS = 10_000;
const MATCHER_TICK_INTERVAL_MS = 5_000;
const DEFAULT_MATCHER_RECONCILE_INTERVAL_MS = 15 * 60 * 1000;
const MAX_TIMER_INTERVAL_MS = 2_147_483_647;

export function matcherReconcileIntervalMs(raw: string | undefined): number {
  const parsed = raw == null || raw.trim() === '' ? DEFAULT_MATCHER_RECONCILE_INTERVAL_MS : Number(raw);
  return Number.isFinite(parsed)
    ? Math.min(MAX_TIMER_INTERVAL_MS, Math.max(60_000, Math.floor(parsed)))
    : DEFAULT_MATCHER_RECONCILE_INTERVAL_MS;
}

const MATCHER_RECONCILE_INTERVAL_MS = matcherReconcileIntervalMs(process.env.MATCHER_RECONCILE_INTERVAL_MS);

export interface SingleFlight<T> {
  (): Promise<T>;
  /** Wait for the current flight to settle; used to drain cleanly on shutdown. */
  waitForIdle(): Promise<void>;
}

/** Coalesce overlapping timer callbacks onto one promise, then reopen after settlement. */
export function createSingleFlight<T>(task: () => Promise<T>): SingleFlight<T> {
  let inFlight: Promise<T> | undefined;
  const run = (() => {
    if (inFlight) return inFlight;
    const current = task();
    const guarded = current.finally(() => {
      if (inFlight === guarded) inFlight = undefined;
    });
    inFlight = guarded;
    return guarded;
  }) as SingleFlight<T>;
  run.waitForIdle = async () => {
    const current = inFlight;
    if (current) await current.then(() => undefined, () => undefined);
  };
  return run;
}

export function isRuleCacheExpired(lastRefreshedAt: number, now: number, ttlMs = CACHE_TTL_MS): boolean {
  return lastRefreshedAt === 0 || now < lastRefreshedAt || now - lastRefreshedAt >= ttlMs;
}

export async function startMatcher(): Promise<void> {
  const config = loadConfig();
  const log = rootLogger.child({ component: 'matcher' });
  const db = await ChatDatabase.open(config.databaseUrl);
  log.info({ db: databaseLogTarget(config.databaseUrl) }, 'matcher starting');

  // Load through the retryable tick, including the first startup read.
  let ruleCache: Awaited<ReturnType<typeof db.rules.listEnabledRulesForMatcher>> = [];
  let ruleCacheRefreshedAt = 0;
  let shuttingDown = false;

  async function refreshRuleCache(force = false): Promise<void> {
    const now = performance.now();
    if (!force && !isRuleCacheExpired(ruleCacheRefreshedAt, now)) return;
    const refreshed = await db.rules.listEnabledRulesForMatcher();
    ruleCache = refreshed;
    // performance.now() is monotonic, unlike wall-clock time. NTP/timezone
    // corrections therefore cannot pin a stale cache in the future.
    ruleCacheRefreshedAt = performance.now();
    log.info({ count: ruleCache.length }, 'matcher rule cache refreshed');
  }

  async function backfillOutbox(): Promise<void> {
    const inserted = await db.alerts.backfillAlertEventsFromMessages(2000);
    if (inserted > 0) log.warn({ inserted }, 'matcher backfilled missing alert_events');
  }

  async function runOnce(): Promise<void> {
    await refreshRuleCache();
    const events = await db.alerts.claimPendingAlertEvents(100);
    if (events.length === 0) return;
    log.info({ count: events.length }, 'matcher claimed alert_events');

    for (const event of events) {
      try {
        const result = await processAlertEvent(db, ruleCache, event, log, config.timezone);
        if (result.outcome === 'processed') await db.alerts.markAlertEventDone(event.id);
      } catch (error) {
        log.warn({
          err: error,
          eventId: event.id,
          messageId: event.messageId,
        }, 'matcher failed to process alert event; refreshing rules and retrying once');

        // A rule can be edited/deleted after it was cached but before its hit is
        // persisted. Refresh immediately so a stale foreign-key reference does
        // not leave the event stuck for the five-minute claim timeout.
        try {
          await refreshRuleCache(true);
          const retried = await processAlertEvent(db, ruleCache, event, log, config.timezone);
          if (retried.outcome === 'processed') await db.alerts.markAlertEventDone(event.id);
          log.info({ eventId: event.id, messageId: event.messageId }, 'matcher recovered alert event after rule refresh');
        } catch (retryError) {
          log.error({
            err: retryError,
            eventId: event.id,
            messageId: event.messageId,
          }, 'matcher failed to process alert event after rule refresh; will retry after claim timeout');
        }
      }
    }
  }

  const runTick = createSingleFlight(runOnce);
  const runBackfill = createSingleFlight(backfillOutbox);
  const runQuoteRepairs = createSingleFlight(async () => {
    const result = await db.quoteRepairs.runBatch();
    if (result.deferred > 0) log.warn(result, 'quote repairs deferred; acquisition remains independent');
  });
  const runReconcile = createSingleFlight(async () => {
    const results = await Promise.allSettled([
      runBackfill(),
      db.activity.pruneOlderThan(Math.floor(Date.now() / 1000) - 90 * 24 * 60 * 60),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
  });

  const tick = () => runTick().catch((error: unknown) => {
    log.error({ err: error instanceof Error ? error.message : String(error) }, 'matcher loop failed');
  });

  const reconcile = () => runReconcile().catch((error: unknown) => {
    log.error({ err: error instanceof Error ? error.message : String(error) }, 'matcher reconcile loop failed');
  });
  const repairQuotes = () => runQuoteRepairs().catch((error: unknown) => {
    log.error({ err: error instanceof Error ? error.message : String(error) }, 'quote repair loop failed');
  });
  const backfill = () => runBackfill().catch((error: unknown) => {
    log.error({ err: error instanceof Error ? error.message : String(error) }, 'bounded outbox scan failed');
  });
  const loop = setInterval(tick, MATCHER_TICK_INTERVAL_MS);
  // Each pass checks at most 2000 message keys, even at the end of a fully
  // reconciled archive. Advance regularly instead of one whole-history scan.
  const backfillLoop = setInterval(backfill, MATCHER_TICK_INTERVAL_MS);
  const quoteLoop = setInterval(repairQuotes, MATCHER_TICK_INTERVAL_MS);
  const reconcileLoop = setInterval(reconcile, MATCHER_RECONCILE_INTERVAL_MS);

  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(loop);
    clearInterval(backfillLoop);
    clearInterval(quoteLoop);
    clearInterval(reconcileLoop);
    log.info({ signal }, 'matcher shutting down');
    await Promise.all([runTick.waitForIdle(), runReconcile.waitForIdle(), runBackfill.waitForIdle(), runQuoteRepairs.waitForIdle()]);
    await db.close();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // Startup uses the same failure handling as later ticks. Reconciliation is
  // an independent integrity net: a slow/failing scan must not stop matching.
  await Promise.all([tick(), reconcile(), repairQuotes()]);
}
