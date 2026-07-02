import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { buildRuleMatch, evaluatePushStrategy, type RuleAlertPayloadInput } from '../notify/rules.js';
import { buildRouteMatch, type TelegramAlertPayloadInput } from './telegram-routing.js';

const CACHE_TTL_MS = 10_000;

export async function startMatcher(): Promise<void> {
  const config = loadConfig();
  const log = rootLogger.child({ component: 'matcher' });
  const db = await ChatDatabase.open(config.databaseUrl);
  const legacyRoutes = process.env.MATCHER_LEGACY_ROUTES === '1';
  log.info({ db: config.databaseUrl, legacyRoutes }, 'matcher starting');

  let ruleCache = await db.rules.listEnabledRulesForMatcher();
  let ruleCacheRefreshedAt = 0;
  let routeCache = await db.telegram.listEnabledTelegramRoutes();
  let routeCacheRefreshedAt = 0;
  let keywordCache = new Set<string>();
  let keywordCacheRefreshedAt = 0;
  let shuttingDown = false;

  async function refreshRuleCache(force = false): Promise<void> {
    if (legacyRoutes) return;
    const now = Date.now();
    if (!force && now - ruleCacheRefreshedAt < CACHE_TTL_MS) return;
    ruleCache = await db.rules.listEnabledRulesForMatcher();
    ruleCacheRefreshedAt = now;
    log.info({ count: ruleCache.length }, 'matcher rule cache refreshed');
  }

  async function refreshLegacyCaches(force = false): Promise<void> {
    if (!legacyRoutes) return;
    const now = Date.now();
    if (force || now - routeCacheRefreshedAt >= CACHE_TTL_MS) {
      routeCache = await db.telegram.listEnabledTelegramRoutes();
      routeCacheRefreshedAt = now;
      log.info({ count: routeCache.length }, 'matcher route cache refreshed');
    }
    if (force || now - keywordCacheRefreshedAt >= CACHE_TTL_MS) {
      keywordCache = new Set(await db.keywords.getEnabledKeywords());
      keywordCacheRefreshedAt = now;
      log.info({ count: keywordCache.size }, 'matcher keyword cache refreshed');
    }
  }

  async function backfillOutbox(): Promise<void> {
    const inserted = await db.alerts.backfillAlertEventsFromMessages(200);
    if (inserted > 0) log.warn({ inserted }, 'matcher backfilled missing alert_events');
  }

  async function runLegacyEvent(event: {
    id: number; accountId: string; groupId: string; messageId: string; source: string; payloadJson: string;
  }): Promise<void> {
    const payload = JSON.parse(event.payloadJson) as TelegramAlertPayloadInput;
    if (!payload || typeof payload !== 'object' || !String(payload.content || '').trim()) {
      await db.alerts.markAlertEventDead(event.id, 'invalid alert payload');
      return;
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
          .map((keyword) => hitIds.get(event.messageId + '\0' + keyword))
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
    }

    if (allJobs.length > 0) {
      await db.telegram.insertTelegramJobs(allJobs);
      log.info({ eventId: event.id, jobs: allJobs.length }, 'matcher inserted legacy telegram_jobs');
    }
  }

  async function runRuleEvent(event: {
    id: number; accountId: string; groupId: string; messageId: string; source: string; payloadJson: string;
  }): Promise<void> {
    const payload = JSON.parse(event.payloadJson) as RuleAlertPayloadInput;
    if (!payload || typeof payload !== 'object' || !String(payload.content || '').trim()) {
      await db.alerts.markAlertEventDead(event.id, 'invalid alert payload');
      return;
    }

    const jobs: Array<{
      alertEventId: number;
      platform: string;
      channelConfigId: number;
      ruleId: number;
      targetChat: string;
      ruleHitIds: number[];
      alertJson: string;
      template?: string;
    }> = [];

    for (const rule of ruleCache) {
      const match = buildRuleMatch(rule, event, payload);
      if (!match) continue;
      const keywordsForHits = match.matchedKeywords.length > 0 ? match.matchedKeywords : [''];
      const hitIds = await db.rules.recordRuleHits(keywordsForHits.map((matchedKeyword) => ({
        ruleId: match.ruleId,
        accountId: event.accountId,
        groupId: event.groupId,
        messageId: event.messageId,
        matchedKeyword,
        messageTime: payload.messageTime,
        senderUid: payload.senderUid || undefined,
        senderName: payload.senderName || undefined,
      })));
      const ruleHitIds = keywordsForHits
        .map((keyword) => hitIds.get(match.ruleId + '\0' + event.messageId + '\0' + keyword))
        .filter((value): value is number => typeof value === 'number');
      const strategy = rule.pushStrategy || {};
      const nowEpoch = Math.floor(Date.now() / 1000);
      const hourStart = nowEpoch - 3600;
      const decision = evaluatePushStrategy({
        strategy,
        nowEpoch,
        lastSentAt: await db.rules.getLastSentAtForRule(match.ruleId),
        sentInCurrentHour: await db.rules.countPushesForRuleSince(match.ruleId, hourStart),
      });
      if (decision.allowed) {
        jobs.push({
          alertEventId: event.id,
          platform: match.platform,
          channelConfigId: match.channelConfigId,
          ruleId: match.ruleId,
          targetChat: match.targetChat,
          ruleHitIds,
          alertJson: JSON.stringify({
            ...match.alert,
            accountId: event.accountId,
            groupId: event.groupId,
            messageId: event.messageId,
            ruleId: match.ruleId,
            routeSource: match.source,
          }),
          template: match.template,
        });
      } else {
        log.info({ eventId: event.id, ruleId: match.ruleId, reason: decision.reason }, 'matcher suppressed push by strategy');
      }
      log.info({
        eventId: event.id,
        messageId: event.messageId,
        ruleId: match.ruleId,
        platform: match.platform,
        channelConfigId: match.channelConfigId,
        trigger: match.source,
        matchedKeywords: match.matchedKeywords,
      }, 'matcher produced rule match');
    }

    if (jobs.length > 0) {
      await db.rules.insertPushJobs(jobs);
      log.info({ eventId: event.id, jobs: jobs.length }, 'matcher inserted push_jobs');
    } else {
      log.info({ eventId: event.id, messageId: event.messageId }, 'matcher found no matching rule');
    }
  }

  async function runOnce(): Promise<void> {
    await Promise.all([refreshRuleCache(), refreshLegacyCaches(), backfillOutbox()]);
    const events = await db.alerts.claimPendingAlertEvents(100);
    if (events.length === 0) return;
    log.info({ count: events.length }, 'matcher claimed alert_events');

    for (const event of events) {
      try {
        if (legacyRoutes) await runLegacyEvent(event);
        else await runRuleEvent(event);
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
    Promise.all([
      backfillOutbox(),
      db.activity.pruneOlderThan(Math.floor(Date.now() / 1000) - 90 * 24 * 60 * 60),
    ]).catch((error) => {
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
