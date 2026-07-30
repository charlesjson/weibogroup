import type { ChatDatabase } from '../db/index.js';
import type { RuleWithTarget } from '../db/repo/rules.js';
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
  suppressed: Array<{ ruleId: number; reason: string }>;
}

/**
 * The matcher's per-event orchestration: payload parse → rule matching →
 * rule_hits → push strategy → push_jobs. This is the module's interface — the
 * matcher service's poll loop is just claim → processAlertEvent → mark done.
 */
export async function processAlertEvent(
  db: MatchEventDb,
  rules: RuleWithTarget[],
  event: AlertEventRow,
  log?: Logger,
  timeZone?: string,
): Promise<ProcessAlertEventResult> {
  const payload = parseAlertEventPayload(event.payloadJson);
  if (!payload || !payload.content.trim()) {
    await db.alerts.markAlertEventDead(event.id, 'invalid alert payload');
    return { outcome: 'dead', hitCount: 0, pushJobCount: 0, suppressed: [] };
  }
  const account = await db.accounts.getAccount(event.accountId);
  if (!account || typeof account.ownerUserId !== 'string') {
    await db.alerts.markAlertEventDead(event.id, 'alert account owner is missing');
    return { outcome: 'dead', hitCount: 0, pushJobCount: 0, suppressed: [] };
  }
  const ownerRules = rules.filter((rule) => rule.ownerUserId === account.ownerUserId);

  const jobs: Array<{
    ownerUserId?: string;
    alertEventId: number;
    platform: string;
    channelConfigId: number;
    ruleId: number;
    targetChat: string;
    ruleHitIds: number[];
    alertJson: string;
    template?: string;
  }> = [];
  const suppressed: Array<{ ruleId: number; reason: string }> = [];
  let hitCount = 0;

  for (const rule of ownerRules) {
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
    hitCount += ruleHitIds.length;
    const strategy = rule.pushStrategy || {};
    const nowEpoch = Math.floor(Date.now() / 1000);
    const hourStart = nowEpoch - 3600;
    const decision = evaluatePushStrategy({
      strategy,
      nowEpoch,
      timeZone,
      lastSentAt: await db.rules.getLastPushActivityAtForRule(match.ruleId),
      sentInCurrentHour: await db.rules.countPushesForRuleSince(match.ruleId, hourStart),
    });
    if (decision.allowed) {
      jobs.push({
        ownerUserId: rule.ownerUserId,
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
      suppressed.push({ ruleId: match.ruleId, reason: decision.reason || 'suppressed' });
      log?.info({ eventId: event.id, ruleId: match.ruleId, reason: decision.reason }, 'matcher suppressed push by strategy');
    }
    log?.info({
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
    log?.info({ eventId: event.id, jobs: jobs.length }, 'matcher inserted push_jobs');
  } else {
    log?.info({ eventId: event.id, messageId: event.messageId }, 'matcher found no matching rule');
  }
  return { outcome: 'processed', hitCount, pushJobCount: jobs.length, suppressed };
}
