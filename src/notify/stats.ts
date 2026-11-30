import type { ChatStatsRow, KeywordStatsRow, NotifyStatsRow, RuleStatsRow } from '../db/repo/rules.js';

export interface StatsSummary extends NotifyStatsRow {
  successRate: number;
}

export interface OverviewTotals extends StatsSummary {
  channelCount: number;
  chatCount: number;
  ruleCount: number;
  keywordCount: number;
}

export interface ChannelOverviewRow extends StatsSummary {
  platform: string;
  channelConfigId: number;
  chatCount: number;
  ruleCount: number;
}

export function successRate(row: Pick<NotifyStatsRow, 'pushCount' | 'sentCount'>): number {
  if (row.pushCount <= 0) return 1;
  return Number((row.sentCount / row.pushCount).toFixed(4));
}

export function summarizeRows(
  rows: Array<
    Pick<
      NotifyStatsRow,
      'platform' | 'channelConfigId' | 'hitCount' | 'pushCount' | 'sentCount' | 'failedCount' | 'deadCount'
    >
  >,
): ChannelOverviewRow[] {
  const buckets = new Map<string, ChannelOverviewRow>();
  for (const row of rows) {
    const key: string = row.platform + ':' + row.channelConfigId;
    const bucket: ChannelOverviewRow = buckets.get(key) || {
      platform: row.platform,
      channelConfigId: row.channelConfigId,
      hitCount: 0,
      pushCount: 0,
      sentCount: 0,
      failedCount: 0,
      deadCount: 0,
      successRate: 1,
      chatCount: 0,
      ruleCount: 0,
    };
    bucket.hitCount += row.hitCount;
    bucket.pushCount += row.pushCount;
    bucket.sentCount += row.sentCount;
    bucket.failedCount += row.failedCount;
    bucket.deadCount += row.deadCount;
    buckets.set(key, bucket);
  }
  return Array.from(buckets.values())
    .map((row) => ({ ...row, successRate: successRate(row) }))
    .sort((a, b) => a.platform.localeCompare(b.platform) || a.channelConfigId - b.channelConfigId);
}

function uniqueRuleRows(rows: RuleStatsRow[]): RuleStatsRow[] {
  return Array.from(new Map(rows.map((rule) => [rule.ruleId, rule])).values());
}

export function buildOverview(input: {
  chats: ChatStatsRow[];
  rules: RuleStatsRow[];
  keywords: KeywordStatsRow[];
}): { totals: OverviewTotals; channels: ChannelOverviewRow[] } {
  const channels: {
    hitCount: number;
    chatCount: number;
    ruleCount: number;
    platform: string;
    channelConfigId: number;
    successRate: number;
    pushCount: number;
    sentCount: number;
    failedCount: number;
    deadCount: number;
  }[] = summarizeRows(input.chats).map((row) => {
    const rules: RuleStatsRow[] = uniqueRuleRows(
      input.rules.filter(
        (rule) => rule.platform === row.platform && rule.channelConfigId === row.channelConfigId,
      ),
    );
    return {
      ...row,
      hitCount: rules.reduce((sum, rule) => sum + rule.hitCount, 0),
      chatCount: input.chats.filter(
        (chat) => chat.platform === row.platform && chat.channelConfigId === row.channelConfigId,
      ).length,
      ruleCount: rules.length,
    };
  });
  const rules: RuleStatsRow[] = uniqueRuleRows(input.rules);
  const totals: {
    platform: string;
    channelConfigId: number;
    hitCount: number;
    pushCount: number;
    sentCount: number;
    failedCount: number;
    deadCount: number;
    successRate: number;
    channelCount: number;
    chatCount: number;
    ruleCount: number;
    keywordCount: number;
  } = {
    platform: 'all',
    channelConfigId: 0,
    hitCount: rules.reduce((sum, rule) => sum + rule.hitCount, 0),
    pushCount: input.chats.reduce((sum, row) => sum + row.pushCount, 0),
    sentCount: input.chats.reduce((sum, row) => sum + row.sentCount, 0),
    failedCount: input.chats.reduce((sum, row) => sum + row.failedCount, 0),
    deadCount: input.chats.reduce((sum, row) => sum + row.deadCount, 0),
    successRate: 1,
    channelCount: channels.length,
    chatCount: input.chats.length,
    ruleCount: rules.length,
    keywordCount: new Set(input.keywords.map((row) => row.platform + ':' + row.keyword)).size,
  };
  return { totals: { ...totals, successRate: successRate(totals) }, channels };
}
