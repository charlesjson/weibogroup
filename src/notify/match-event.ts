import type { ChatDatabase } from '../db/index.js';
import type { MatcherRule } from '../db/repo/rules.js';
import type { Logger } from '../logger.js';
import { parseAlertEventPayload } from './alert-payload.js';
import { buildRuleMatch, evaluatePushStrategy } from './rules.js';

/** Capability the per-event orchestration actually needs from the database. */
export type MatchEventDb = Pick<ChatDatabase, 'rules' | 'alerts' | 'accounts'>;

export interface AlertEventRow {
  id: number;
  accountId: string;
  groupId: string;
  messageId: string;
  source: string;
  payloadJson: string;
}

export interface ProcessAlertEventResult {
  /** 'dead' means the event was dead-lettered here; 'processed' means the caller should mark it done. */
  outcome: 'processed' | 'dead';
  hitCount: number;
  pushJobCount: number;
  suppressed: Array<{ ruleId: number; destinationId: number; reason: string }>;
}

/**
 * The matcher's per-event orchestration: payload parse → rule matching →
 * rule_hits → push strategy → push_jobs. This is the module's interface — the
 * matcher service's poll loop is just claim → processAlertEvent → mark done.
 */
export async function processAlertEvent(
  db: MatchEventDb,
  rules: MatcherRule[],
  event: AlertEventRow,
  log?: Logger,
  timeZone?: string,
): Promise<ProcessAlertEventResult> {
  const payload: ReturnType<typeof parseAlertEventPayload> = parseAlertEventPayload(event.payloadJson);
  if (!payload || !payload.content.trim()) {
    await db.alerts.markAlertEventDead(event.id, 'invalid alert payload');
    return { outcome: 'dead', hitCount: 0, pushJobCount: 0, suppressed: [] };
  }
  const account: Record<string, unknown> | undefined = await db.accounts.getAccount(event.accountId);
  if (!account || typeof account.ownerUserId !== 'string') {
    await db.alerts.markAlertEventDead(event.id, 'alert account owner is missing');
    return { outcome: 'dead', hitCount: 0, pushJobCount: 0, suppressed: [] };
  }
  const ownerRules: MatcherRule[] = rules.filter((rule) => rule.ownerUserId === account.ownerUserId);

  const jobs: Array<{
    ownerUserId: string;
    alertEventId: number;
    platform: string;
    channelConfigId: number;
    ruleId: number;
    destinationId: number;
    targetChat: string;
    ruleHitIds: number[];
    alertJson: string;
    template?: string;
  }> = [];
  const suppressed: Array<{ ruleId: number; destinationId: number; reason: string }> = [];
  let hitCount: number = 0;

  for (const rule of ownerRules) {
    const match: ReturnType<typeof buildRuleMatch> = buildRuleMatch(rule, event, payload);
    if (!match) continue;
    const keywordsForHits: string[] = match.matchedKeywords.length > 0 ? match.matchedKeywords : [''];
    const hitIds: Map<string, number> = await db.rules.recordRuleHits(
      keywordsForHits.map((matchedKeyword) => ({
        ruleId: match.ruleId,
        accountId: event.accountId,
        groupId: event.groupId,
        messageId: event.messageId,
        matchedKeyword,
        messageTime: payload.messageTime,
        senderUid: payload.senderUid || undefined,
        senderName: payload.senderName || undefined,
      })),
    );
    const ruleHitIds: number[] = keywordsForHits
      .map((keyword) => hitIds.get(match.ruleId + '\0' + event.messageId + '\0' + keyword))
      .filter((value): value is number => typeof value === 'number');
    hitCount += ruleHitIds.length;
    const alertJson: string = JSON.stringify({
      ...match.alert,
      accountId: event.accountId,
      groupId: event.groupId,
      messageId: event.messageId,
      ruleId: match.ruleId,
      routeSource: match.source,
    });
    for (const destination of rule.destinations) {
      if (destination.enabled !== 1 || destination.targetEnabled !== 1) continue;
      const nowEpoch: number = Math.floor(Date.now() / 1000);
      const hourStart: number = nowEpoch - 3600;
      const decision: ReturnType<typeof evaluatePushStrategy> = evaluatePushStrategy({
        strategy: destination.pushStrategy || {},
        nowEpoch,
        timeZone,
        lastSentAt: await db.rules.getLastPushActivityAtForDestination(destination.id),
        sentInCurrentHour: await db.rules.countPushesForDestinationSince(destination.id, hourStart),
      });
      if (decision.allowed) {
        jobs.push({
          ownerUserId: rule.ownerUserId,
          alertEventId: event.id,
          platform: destination.platform,
          channelConfigId: destination.channelConfigId,
          ruleId: match.ruleId,
          destinationId: destination.id,
          targetChat: destination.targetChat,
          ruleHitIds,
          alertJson,
          template: destination.template || undefined,
        });
      } else {
        suppressed.push({
          ruleId: match.ruleId,
          destinationId: destination.id,
          reason: decision.reason || 'suppressed',
        });
        log?.info(
          {
            eventId: event.id,
            ruleId: match.ruleId,
            destinationId: destination.id,
            reason: decision.reason,
          },
          'matcher suppressed push by strategy',
        );
      }
    }
    log?.info(
      {
        eventId: event.id,
        messageId: event.messageId,
        ruleId: match.ruleId,
        destinationCount: rule.destinations.length,
        trigger: match.source,
        matchedKeywords: match.matchedKeywords,
      },
      'matcher produced rule match',
    );
  }

  if (jobs.length > 0) {
    await db.rules.insertPushJobs(jobs);
    log?.info({ eventId: event.id, jobs: jobs.length }, 'matcher inserted push_jobs');
  } else {
    log?.info({ eventId: event.id, messageId: event.messageId }, 'matcher found no matching rule');
  }
  return { outcome: 'processed', hitCount, pushJobCount: jobs.length, suppressed };
}
