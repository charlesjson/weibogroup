import { and, asc, desc, eq, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { monitorRules, pushJobs, pushTargets, ruleHits } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';

export type MatchType = 'contains' | 'exact' | 'regex';

export interface RuleInput {
  platform: string;
  channelConfigId: number;
  targetId: number;
  name?: string;
  keywords?: string[];
  matchType?: MatchType;
  sourceAccounts?: string[];
  sourceGroups?: string[];
  sourceSenderUids?: string[];
  sourceSenderNames?: string[];
  template?: string;
  pushStrategy?: Record<string, unknown>;
  enabled?: boolean;
  createdBy?: string;
}

export interface RuleWithTarget {
  id: number;
  platform: string;
  channelConfigId: number;
  targetId: number;
  targetChat: string;
  targetEnabled: number;
  name: string;
  keywords: string[];
  matchType: string;
  sourceAccounts: string[];
  sourceGroups: string[];
  sourceSenderUids: string[];
  sourceSenderNames: string[];
  template: string;
  pushStrategy: Record<string, unknown>;
  enabled: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  hitCount: number;
}

function assertRuleKeywords(keywords: string[] | undefined, matchType: string | undefined): void {
  if (matchType === 'regex') {
    for (const keyword of keywords ?? []) {
      if (keyword.length > 200) throw new Error('正则规则不能超过 200 个字符');
    }
  }
}

export class RulesRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async createRule(input: RuleInput): Promise<{ id: number }> {
    assertRuleKeywords(input.keywords, input.matchType);
    const [row] = await this.db
      .insert(monitorRules)
      .values({
        platform: input.platform,
        channelConfigId: input.channelConfigId,
        targetId: input.targetId,
        name: input.name ?? '',
        keywords: input.keywords ?? [],
        matchType: input.matchType ?? 'contains',
        sourceAccounts: input.sourceAccounts ?? [],
        sourceGroups: input.sourceGroups ?? [],
        sourceSenderUids: input.sourceSenderUids ?? [],
        sourceSenderNames: input.sourceSenderNames ?? [],
        template: input.template ?? '',
        pushStrategy: input.pushStrategy ?? {},
        enabled: input.enabled === false ? 0 : 1,
        createdBy: input.createdBy ?? 'admin',
        createdAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .returning({ id: monitorRules.id })
      .execute();
    return row;
  }

  async listRules(filters: {
    platform?: string;
    channelConfigId?: number;
    targetId?: number;
    enabled?: boolean;
    q?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<RuleWithTarget[]> {
    const where: SQL[] = [];
    if (filters.platform) where.push(eq(monitorRules.platform, filters.platform));
    if (filters.channelConfigId != null) where.push(eq(monitorRules.channelConfigId, filters.channelConfigId));
    if (filters.targetId != null) where.push(eq(monitorRules.targetId, filters.targetId));
    if (filters.enabled != null) where.push(eq(monitorRules.enabled, filters.enabled ? 1 : 0));
    if (filters.q?.trim()) {
      const q = `%${filters.q.trim()}%`;
      where.push(sql`(${monitorRules.name} ilike ${q} or ${monitorRules.keywords}::text ilike ${q} or ${pushTargets.chatId} ilike ${q})`);
    }

    const rows = await this.db
      .select({
        id: monitorRules.id,
        platform: monitorRules.platform,
        channelConfigId: monitorRules.channelConfigId,
        targetId: monitorRules.targetId,
        targetChat: pushTargets.chatId,
        targetEnabled: pushTargets.enabled,
        name: monitorRules.name,
        keywords: monitorRules.keywords,
        matchType: monitorRules.matchType,
        sourceAccounts: monitorRules.sourceAccounts,
        sourceGroups: monitorRules.sourceGroups,
        sourceSenderUids: monitorRules.sourceSenderUids,
        sourceSenderNames: monitorRules.sourceSenderNames,
        template: monitorRules.template,
        pushStrategy: monitorRules.pushStrategy,
        enabled: monitorRules.enabled,
        createdBy: monitorRules.createdBy,
        createdAt: monitorRules.createdAt,
        updatedAt: monitorRules.updatedAt,
        hitCount: sql<number>`count(${ruleHits.id})::int`,
      })
      .from(monitorRules)
      .innerJoin(pushTargets, eq(pushTargets.id, monitorRules.targetId))
      .leftJoin(ruleHits, eq(ruleHits.ruleId, monitorRules.id))
      .where(where.length ? and(...where) : undefined)
      .groupBy(
        monitorRules.id, monitorRules.platform, monitorRules.channelConfigId, monitorRules.targetId,
        pushTargets.chatId, pushTargets.enabled, monitorRules.name, monitorRules.keywords,
        monitorRules.matchType, monitorRules.sourceAccounts, monitorRules.sourceGroups,
        monitorRules.sourceSenderUids, monitorRules.sourceSenderNames, monitorRules.template,
        monitorRules.pushStrategy, monitorRules.enabled, monitorRules.createdBy,
        monitorRules.createdAt, monitorRules.updatedAt,
      )
      .orderBy(desc(monitorRules.createdAt), desc(monitorRules.id))
      .limit(filters.limit ?? 200)
      .offset(filters.offset ?? 0)
      .execute();
    return rows as RuleWithTarget[];
  }

  async listEnabledRulesForMatcher(): Promise<RuleWithTarget[]> {
    return this.listRules({ enabled: true, limit: 5000 });
  }

  async listRulesForChat(scope: { platform: string; channelConfigId: number; chatId: string }): Promise<RuleWithTarget[]> {
    const rows = await this.listRules({ platform: scope.platform, channelConfigId: scope.channelConfigId, limit: 500 });
    return rows.filter((row) => row.targetChat === scope.chatId);
  }

  async getRuleForChat(scope: { platform: string; channelConfigId: number; chatId: string; ruleId: number }): Promise<RuleWithTarget | undefined> {
    const rows = await this.listRulesForChat(scope);
    return rows.find((row) => row.id === scope.ruleId);
  }

  async updateRule(id: number, patch: Partial<Omit<RuleInput, 'platform' | 'channelConfigId' | 'targetId' | 'createdBy'>>): Promise<void> {
    assertRuleKeywords(patch.keywords, patch.matchType);
    const update: Record<string, unknown> = { updatedAt: nowEpochSql };
    if (patch.name !== undefined) update.name = patch.name;
    if (patch.keywords !== undefined) update.keywords = patch.keywords;
    if (patch.matchType !== undefined) update.matchType = patch.matchType;
    if (patch.sourceAccounts !== undefined) update.sourceAccounts = patch.sourceAccounts;
    if (patch.sourceGroups !== undefined) update.sourceGroups = patch.sourceGroups;
    if (patch.sourceSenderUids !== undefined) update.sourceSenderUids = patch.sourceSenderUids;
    if (patch.sourceSenderNames !== undefined) update.sourceSenderNames = patch.sourceSenderNames;
    if (patch.template !== undefined) update.template = patch.template;
    if (patch.pushStrategy !== undefined) update.pushStrategy = patch.pushStrategy;
    if (patch.enabled !== undefined) update.enabled = patch.enabled ? 1 : 0;
    await this.db.update(monitorRules).set(update).where(eq(monitorRules.id, id)).execute();
  }

  async deleteRule(id: number): Promise<void> {
    await this.db.delete(monitorRules).where(eq(monitorRules.id, id)).execute();
  }

  async recordRuleHits(entries: Array<{
    ruleId: number;
    accountId: string;
    groupId: string;
    messageId: string;
    matchedKeyword: string;
    messageTime?: number;
    senderUid?: string;
    senderName?: string;
  }>): Promise<Map<string, number>> {
    const hitIds = new Map<string, number>();
    if (entries.length === 0) return hitIds;
    const rows = await this.db
      .insert(ruleHits)
      .values(entries.map((entry) => ({
        ruleId: entry.ruleId,
        accountId: entry.accountId,
        groupId: entry.groupId,
        messageId: entry.messageId,
        matchedKeyword: entry.matchedKeyword,
        messageTime: entry.messageTime ?? null,
        senderUid: entry.senderUid ?? null,
        senderName: entry.senderName ?? null,
        createdAt: nowEpochSql,
      })))
      .onConflictDoNothing({
        target: [ruleHits.ruleId, ruleHits.accountId, ruleHits.groupId, ruleHits.messageId, ruleHits.matchedKeyword],
      })
      .returning({ id: ruleHits.id, ruleId: ruleHits.ruleId, messageId: ruleHits.messageId, matchedKeyword: ruleHits.matchedKeyword })
      .execute();
    for (const row of rows) hitIds.set(`${row.ruleId}\0${row.messageId}\0${row.matchedKeyword}`, row.id);
    return hitIds;
  }

  async insertPushJobs(jobs: Array<{
    alertEventId: number;
    platform: string;
    channelConfigId: number;
    ruleId: number;
    targetChat: string;
    ruleHitIds: number[];
    alertJson: string;
    template?: string;
  }>): Promise<void> {
    if (jobs.length === 0) return;
    await this.db
      .insert(pushJobs)
      .values(jobs.map((job) => ({
        alertEventId: job.alertEventId,
        platform: job.platform,
        channelConfigId: job.channelConfigId,
        ruleId: job.ruleId,
        targetChat: job.targetChat,
        ruleHitIds: job.ruleHitIds,
        alertJson: job.alertJson,
        template: job.template,
        status: 'queued',
        attempts: 0,
        createdAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })))
      .onConflictDoNothing({
        target: [pushJobs.alertEventId, pushJobs.ruleId, pushJobs.targetChat],
      })
      .execute();
  }

  async claimPushJobs(platform: string, limit: number): Promise<Array<typeof pushJobs.$inferSelect>> {
    const staleEpoch = sql`${nowEpochSql} - 900`;
    return this.db
      .update(pushJobs)
      .set({ status: 'sending', claimedAt: nowEpochSql })
      .where(sql`id IN (
        SELECT id FROM ${pushJobs}
        WHERE platform = ${platform}
          AND (
            (status IN ('queued', 'failed') AND (next_retry_at IS NULL OR next_retry_at <= ${nowEpochSql}))
            OR (status = 'sending' AND claimed_at IS NOT NULL AND claimed_at <= ${staleEpoch})
          )
        ORDER BY created_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )`)
      .returning()
      .execute();
  }

  async markPushJobSent(id: number): Promise<void> {
    await this.db
      .update(pushJobs)
      .set({ status: 'sent', sentAt: nowEpochSql, nextRetryAt: null, lastError: null, updatedAt: nowEpochSql })
      .where(eq(pushJobs.id, id))
      .execute();
  }

  async markPushJobFailed(id: number, error: string, nextRetryDelaySec: number): Promise<void> {
    await this.db
      .update(pushJobs)
      .set({
        status: 'failed',
        attempts: sql`${pushJobs.attempts} + 1`,
        nextRetryAt: sql`${nowEpochSql} + ${nextRetryDelaySec}`,
        lastError: error,
        updatedAt: nowEpochSql,
      })
      .where(eq(pushJobs.id, id))
      .execute();
  }

  async markPushJobDead(id: number, error: string): Promise<void> {
    await this.db.update(pushJobs).set({ status: 'dead', lastError: error, updatedAt: nowEpochSql }).where(eq(pushJobs.id, id)).execute();
  }

  async cancelPushJobs(platform: string, channelConfigId: number): Promise<void> {
    await this.db
      .update(pushJobs)
      .set({ status: 'cancelled', updatedAt: nowEpochSql })
      .where(and(eq(pushJobs.platform, platform), eq(pushJobs.channelConfigId, channelConfigId), sql`status IN ('queued', 'failed')`))
      .execute();
  }

  async listRecentPushJobs(filters: {
    platform?: string;
    channelConfigId?: number;
    status?: string;
    limit?: number;
  } = {}): Promise<Array<typeof pushJobs.$inferSelect>> {
    const where: SQL[] = [];
    if (filters.platform) where.push(eq(pushJobs.platform, filters.platform));
    if (filters.channelConfigId != null) where.push(eq(pushJobs.channelConfigId, filters.channelConfigId));
    if (filters.status) where.push(eq(pushJobs.status, filters.status));
    return this.db
      .select()
      .from(pushJobs)
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(pushJobs.createdAt), desc(pushJobs.id))
      .limit(filters.limit ?? 50)
      .execute();
  }

  async countTodayPushesForChat(scope: { platform: string; channelConfigId: number; chatId: string; todayStart: number }): Promise<number> {
    const rows = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(pushJobs)
      .where(and(
        eq(pushJobs.platform, scope.platform),
        eq(pushJobs.channelConfigId, scope.channelConfigId),
        eq(pushJobs.targetChat, scope.chatId),
        sql`${pushJobs.createdAt} >= ${scope.todayStart}`,
      ))
      .execute();
    return Number(rows[0]?.count ?? 0);
  }

  async getLastSentAtForRule(ruleId: number): Promise<number | undefined> {
    const rows = await this.db
      .select({ sentAt: pushJobs.sentAt })
      .from(pushJobs)
      .where(and(eq(pushJobs.ruleId, ruleId), eq(pushJobs.status, 'sent'), sql`${pushJobs.sentAt} is not null`))
      .orderBy(desc(pushJobs.sentAt))
      .limit(1)
      .execute();
    return rows[0]?.sentAt ?? undefined;
  }

  async countPushesForRuleSince(ruleId: number, since: number): Promise<number> {
    const rows = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(pushJobs)
      .where(and(
        eq(pushJobs.ruleId, ruleId),
        sql`${pushJobs.createdAt} >= ${since}`,
        sql`${pushJobs.status} <> 'cancelled'`,
      ))
      .execute();
    return Number(rows[0]?.count ?? 0);
  }
}
