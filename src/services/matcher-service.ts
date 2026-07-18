import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { processAlertEvent } from '../notify/match-event.js';
import { performance } from 'node:perf_hooks';
import { databaseLogTarget } from '../utils/connection-string.js';

const CACHE_TTL_MS = 10_000;

export function isRuleCacheExpired(lastRefreshedAt: number, now: number, ttlMs = CACHE_TTL_MS): boolean {
  return lastRefreshedAt === 0 || now < lastRefreshedAt || now - lastRefreshedAt >= ttlMs;
}

export async function startMatcher(): Promise<void> {
  const config = loadConfig();
  const log = rootLogger.child({ component: 'matcher' });
  const db = await ChatDatabase.open(config.databaseUrl);
  log.info({ db: databaseLogTarget(config.databaseUrl) }, 'matcher starting');

  let ruleCache = await db.rules.listEnabledRulesForMatcher();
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
    const inserted = await db.alerts.backfillAlertEventsFromMessages(200);
    if (inserted > 0) log.warn({ inserted }, 'matcher backfilled missing alert_events');
  }

  async function runOnce(): Promise<void> {
    await Promise.all([refreshRuleCache(), backfillOutbox()]);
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

  const loop = setInterval(() => {
    runOnce().catch((error: unknown) => {
      log.error({ err: error instanceof Error ? error.message : String(error) }, 'matcher loop failed');
    });
  }, 5000);

  const reconcileLoop = setInterval(() => {
    Promise.all([
      backfillOutbox(),
      db.activity.pruneOlderThan(Math.floor(Date.now() / 1000) - 90 * 24 * 60 * 60),
    ]).catch((error: unknown) => {
      log.error({ err: error instanceof Error ? error.message : String(error) }, 'matcher reconcile loop failed');
    });
  }, 30_000);

  await runOnce();

  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(loop);
    clearInterval(reconcileLoop);
    log.info({ signal }, 'matcher shutting down');
    await db.close();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
