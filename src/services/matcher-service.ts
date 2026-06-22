import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { buildRouteMatch, type TelegramAlertPayloadInput } from './telegram-routing.js';

const CACHE_TTL_MS = 10_000;

export async function startMatcher(): Promise<void> {
  const config = loadConfig();
  const log = rootLogger.child({ component: 'matcher' });
  const db = await ChatDatabase.open(config.databaseUrl);
  log.info({ db: config.databaseUrl }, 'matcher starting');

  let routeCache = await db.telegram.listEnabledTelegramRoutes();
  let routeCacheRefreshedAt = 0;
  let keywordCache = new Set<string>();
  let keywordCacheRefreshedAt = 0;
  let shuttingDown = false;

  async function refreshRouteCache(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - routeCacheRefreshedAt < CACHE_TTL_MS) return;
    routeCache = await db.telegram.listEnabledTelegramRoutes();
    routeCacheRefreshedAt = now;
    log.info({ count: routeCache.length }, 'matcher route cache refreshed');
  }

  async function refreshKeywordCache(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - keywordCacheRefreshedAt < CACHE_TTL_MS) return;
    keywordCache = new Set(await db.keywords.getEnabledKeywords());
    keywordCacheRefreshedAt = now;
    log.info({ count: keywordCache.size }, 'matcher keyword cache refreshed');
  }

  async function backfillOutbox(): Promise<void> {
    const inserted = await db.alerts.backfillAlertEventsFromMessages(200);
    if (inserted > 0) {
      log.warn({ inserted }, 'matcher backfilled missing alert_events');
    }
  }

  async function runOnce(): Promise<void> {
    await Promise.all([refreshRouteCache(), refreshKeywordCache(), backfillOutbox()]);
    const events = await db.alerts.claimPendingAlertEvents(100);
    if (events.length === 0) return;

    log.info({ count: events.length }, 'matcher claimed alert_events');

    for (const event of events) {
      try {
        const payload = JSON.parse(event.payloadJson) as TelegramAlertPayloadInput;
        if (!payload || typeof payload !== 'object' || !String(payload.content || '').trim()) {
          await db.alerts.markAlertEventDead(event.id, 'invalid alert payload');
          log.warn({ eventId: event.id, messageId: event.messageId }, 'matcher dropped invalid alert event');
          continue;
        }

        const allJobs: Array<{
          alertEventId: number;
          routeId: number;
          botId: number;
          targetChat: string;
          keywords: string[];
          keywordHitIds: number[];
          alertJson: string;
          template?: string;
        }> = [];

        for (const route of routeCache) {
          const match = buildRouteMatch(route, event, payload, keywordCache);
          if (!match) continue;

          let keywordHitIds: number[] = [];
          if (match.keywords.length > 0) {
            const hitIds = await db.keywords.recordKeywordHits(match.keywords.map((keyword) => ({
              accountId: event.accountId,
              groupId: event.groupId,
              messageId: event.messageId,
              keyword,
              messageTime: payload.messageTime,
              senderUid: payload.senderUid || undefined,
              senderName: payload.senderName || undefined,
            })));
            keywordHitIds = match.keywords
              .map((keyword) => hitIds.get(`${event.messageId}\0${keyword}`))
              .filter((value): value is number => typeof value === 'number');
          }

          const alertJson = JSON.stringify({
            ...match.alert,
            accountId: event.accountId,
            groupId: event.groupId,
            messageId: event.messageId,
            routeLabel: match.routeLabel,
            routeSource: match.source,
          });

          for (const target of match.targets) {
            allJobs.push({
              alertEventId: event.id,
              routeId: match.routeId,
              botId: match.botId,
              targetChat: target,
              keywords: match.keywords,
              keywordHitIds,
              alertJson,
              template: match.template,
            });
          }

          log.info({
            eventId: event.id,
            messageId: event.messageId,
            routeId: match.routeId,
            botId: match.botId,
            trigger: match.source,
            targetCount: match.targets.length,
            matchedKeywords: match.keywords,
          }, 'matcher produced route match');
        }

        if (allJobs.length > 0) {
          await db.telegram.insertTelegramJobs(allJobs);
          log.info({ eventId: event.id, jobs: allJobs.length }, 'matcher inserted telegram_jobs');
        } else {
          log.info({ eventId: event.id, messageId: event.messageId }, 'matcher found no matching route');
        }

        await db.alerts.markAlertEventDone(event.id);
      } catch (error) {
        log.error({
          err: error instanceof Error ? error.message : String(error),
          eventId: event.id,
          messageId: event.messageId,
        }, 'matcher failed to process alert event; will be retried after claim timeout');
      }
    }
  }

  const loop = setInterval(() => {
    runOnce().catch((error) => {
      log.error({ err: error instanceof Error ? error.message : String(error) }, 'matcher loop failed');
    });
  }, 5000);

  const reconcileLoop = setInterval(() => {
    backfillOutbox().catch((error) => {
      log.error({ err: error instanceof Error ? error.message : String(error) }, 'matcher backfill loop failed');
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
