import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { buildRuleMatch, evaluatePushStrategy, type RuleAlertPayloadInput } from '../notify/rules.js';
import { performance } from 'node:perf_hooks';

const CACHE_TTL_MS = 10_000;

export function isRuleCacheExpired(lastRefreshedAt: number, now: number, ttlMs = CACHE_TTL_MS): boolean {
  return lastRefreshedAt === 0 || now < lastRefreshedAt || now - lastRefreshedAt >= ttlMs;
}

export async function startMatcher(): Promise<void> {
  const config = loadConfig();
  const log = rootLogger.child({ component: 'matcher' });
  const db = await ChatDatabase.open(config.databaseUrl);
  log.info({ db: config.databaseUrl }, 'matcher starting');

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
        lastSentAt: await db.rules.getLastPushActivityAtForRule(match.ruleId),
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
    await Promise.all([refreshRuleCache(), backfillOutbox()]);
    const events = await db.alerts.claimPendingAlertEvents(100);
    if (events.length === 0) return;
    log.info({ count: events.length }, 'matcher claimed alert_events');

    for (const event of events) {
      try {
        await runRuleEvent(event);
        await db.alerts.markAlertEventDone(event.id);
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
          await runRuleEvent(event);
          await db.alerts.markAlertEventDone(event.id);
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
