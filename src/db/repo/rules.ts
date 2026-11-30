import { and, asc, desc, eq, inArray, notInArray, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  accounts,
  monitorRuleDestinations,
  monitorRules,
  pushJobs,
  pushTargets,
  ruleHits,
} from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';
import { DEFAULT_RULE_INGEST_SOURCES, type IngestSource } from '../../notify/ingest-sources.js';
import { ruleConditionError, ruleIngestSourcesError, ruleKeywordsError } from '../../notify/rule-intake.js';
import { lockNotificationChannel } from './channel-lifecycle.js';

export type MatchType = 'contains' | 'exact' | 'regex';
const MATCHER_RULE_PAGE_SIZE = 5000 satisfies number;

export class RuleTargetScopeError extends Error {
  constructor(
    readonly targetId: number,
    readonly platform: string,
    readonly channelConfigId: number,
  ) {
    super(`target ${targetId} does not belong to platform ${platform} channel ${channelConfigId}`);
    this.name = 'RuleTargetScopeError';
  }
}

export class RuleSourceAccountScopeError extends Error {
  constructor(readonly accountIds: string[]) {
    super('sourceAccounts contains an account owned by another user');
    this.name = 'RuleSourceAccountScopeError';
  }
}

export interface RuleInput {
  ownerUserId: string;
  platform: string;
  /** Legacy single-route fields remain accepted during the API transition. */
  channelConfigId?: number;
  targetId?: number;
  targetIds?: number[];
  destinations?: RuleDestinationInput[];
  name?: string;
  keywords?: string[];
  matchType?: MatchType;
  sourceAccounts?: string[];
  sourceGroups?: string[];
  sourceSenderUids?: string[];
  sourceSenderNames?: string[];
  ingestSources?: IngestSource[];
  template?: string;
  pushStrategy?: Record<string, unknown>;
  enabled?: boolean;
  createdBy?: string;
}

export interface RuleDestinationInput {
  targetId: number;
  template?: string;
  pushStrategy?: Record<string, unknown>;
  enabled?: boolean;
}

export interface RuleDestination {
  id: number;
  targetId: number;
  platform: string;
  channelConfigId: number;
  targetChat: string;
  targetEnabled: number;
  enabled: number;
  template: string;
  pushStrategy: Record<string, unknown>;
}

export interface RuleWithDestinations {
  id: number;
  ownerUserId: string;
  platform: string;
  destinations: RuleDestination[];
  name: string;
  keywords: string[];
  matchType: string;
  sourceAccounts: string[];
  sourceGroups: string[];
  sourceSenderUids: string[];
  sourceSenderNames: string[];
  ingestSources: IngestSource[];
  enabled: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  hitCount: number;
}

/** Runtime matching needs rule configuration, without historical hit aggregates. */
export type MatcherRule = Omit<RuleWithDestinations, 'hitCount'>;

export interface NotifyStatsRow {
  platform: string;
  channelConfigId: number;
  hitCount: number;
  pushCount: number;
  sentCount: number;
  failedCount: number;
  deadCount: number;
}

export interface ChatStatsRow extends NotifyStatsRow {
  targetId: number;
  chatId: string;
  chatType: string;
  displayName: string;
  targetEnabled: number;
  ruleCount: number;
}

export interface RuleStatsRow extends NotifyStatsRow {
  ruleId: number;
  targetId: number;
  chatId: string;
  ruleName: string;
  matchType: string;
  enabled: number;
  keywords: string[];
}

export interface KeywordStatsRow extends NotifyStatsRow {
  keyword: string;
  ruleCount: number;
}

// Final DB invariants — same validation table as the intake surfaces
// (`notify/rule-intake.ts`); the repo just turns findings into throws.
function assertRuleKeywords(keywords: string[] | undefined, matchType: string | undefined): void {
  const error: string | undefined = ruleKeywordsError(keywords, matchType);
  if (error) throw new Error(error);
}

/**
 * A rule with neither keywords nor sender filters can never fire
 * (buildRuleMatch requires one of the two), yet used to save fine — the user
 * believes it monitors, it silently never matches. Reject it at write time.
 */
function assertRuleHasCondition(keywords: string[], senderUids: string[], senderNames: string[]): void {
  const error: string | undefined = ruleConditionError(keywords, senderUids, senderNames);
  if (error) throw new Error(error);
}

function assertIngestSources(sources: IngestSource[] | undefined): void {
  const error: string | undefined = ruleIngestSourcesError(sources);
  if (error) throw new Error(error);
}

function pushJobTimeFilters(filters: { from?: number; to?: number }): SQL[] {
  const where: SQL[] = [sql`${pushJobs.status} <> 'cancelled'`];
  if (filters.from != null) where.push(sql`${pushJobs.createdAt} >= ${filters.from}`);
  if (filters.to != null) where.push(sql`${pushJobs.createdAt} <= ${filters.to}`);
  return where;
}

function ruleHitTimeFilters(filters: { from?: number; to?: number }): SQL[] {
  const where: SQL[] = [];
  if (filters.from != null) where.push(sql`${ruleHits.createdAt} >= ${filters.from}`);
  if (filters.to != null) where.push(sql`${ruleHits.createdAt} <= ${filters.to}`);
  return where;
}

export class RulesRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  private destinationInputs(
    input: Pick<RuleInput, 'targetId' | 'targetIds' | 'destinations' | 'template' | 'pushStrategy'>,
  ): RuleDestinationInput[] {
    const raw: RuleDestinationInput[] =
      input.destinations ??
      input.targetIds?.map((targetId) => ({ targetId })) ??
      (input.targetId == null ? [] : [{ targetId: input.targetId }]);
    const byTarget = new Map<number, RuleDestinationInput>();
    for (const destination of raw) {
      const targetId: number = Number(destination.targetId);
      if (!Number.isInteger(targetId) || targetId <= 0)
        throw new Error('targetId must be a positive integer');
      byTarget.set(targetId, {
        targetId,
        template: destination.template ?? input.template,
        pushStrategy: destination.pushStrategy ?? input.pushStrategy,
        enabled: destination.enabled,
      });
    }
    return [...byTarget.values()];
  }

  private async assertDestinationScopes(
    destinations: RuleDestinationInput[],
    platform: string,
    ownerUserId: string,
    legacyChannelConfigId?: number,
  ): Promise<void> {
    if (destinations.length === 0) throw new Error('at least one notification destination is required');
    const targetIds: number[] = destinations.map((destination) => destination.targetId);
    const rows: { id: number; platform: string; channelConfigId: number }[] = await this.db
      .select({
        id: pushTargets.id,
        platform: pushTargets.platform,
        channelConfigId: pushTargets.channelConfigId,
      })
      .from(pushTargets)
      .where(and(eq(pushTargets.ownerUserId, ownerUserId), inArray(pushTargets.id, targetIds)))
      .execute();
    const byId: Map<number, { id: number; platform: string; channelConfigId: number }> = new Map(
      rows.map((row) => [row.id, row]),
    );
    for (const targetId of targetIds) {
      const target: ReturnType<typeof byId.get> = byId.get(targetId);
      if (
        !target ||
        target.platform !== platform ||
        (legacyChannelConfigId != null && target.channelConfigId !== legacyChannelConfigId)
      ) {
        throw new RuleTargetScopeError(
          targetId,
          platform,
          legacyChannelConfigId ?? target?.channelConfigId ?? 0,
        );
      }
    }
  }

  private async assertSourceAccounts(
    ownerUserId: string | undefined,
    accountIds: string[] | undefined,
  ): Promise<void> {
    if (!ownerUserId || !accountIds || accountIds.length === 0) return;
    const uniqueIds: string[] = [...new Set(accountIds)];
    const rows: { accountId: string }[] = await this.db
      .select({ accountId: accounts.accountId })
      .from(accounts)
      .where(and(eq(accounts.ownerUserId, ownerUserId), inArray(accounts.accountId, uniqueIds)));
    if (rows.length !== uniqueIds.length) throw new RuleSourceAccountScopeError(uniqueIds);
  }

  async createRule(input: RuleInput): Promise<{ id: number }> {
    return (await this.createRules([input]))[0]!;
  }

  /** A rule import is one transaction, including final ownership validation. */
  async createRules(inputs: RuleInput[]): Promise<Array<{ id: number }>> {
    if (inputs.length === 0) return [];
    return this.db.transaction(async (tx) => {
      const writer: RulesRepo = new RulesRepo(tx);
      const created: Array<{ id: number }> = [];
      for (const input of inputs) created.push(await writer.insertRule(input));
      return created;
    });
  }

  private async insertRule(input: RuleInput): Promise<{ id: number }> {
    assertRuleKeywords(input.keywords, input.matchType);
    assertRuleHasCondition(input.keywords ?? [], input.sourceSenderUids ?? [], input.sourceSenderNames ?? []);
    assertIngestSources(input.ingestSources);
    const destinations: RuleDestinationInput[] = this.destinationInputs(input);
    await this.assertDestinationScopes(
      destinations,
      input.platform,
      input.ownerUserId,
      input.channelConfigId,
    );
    await this.assertSourceAccounts(input.ownerUserId, input.sourceAccounts);
    const [row]: { id: number }[] = await this.db
      .insert(monitorRules)
      .values({
        ownerUserId: input.ownerUserId,
        platform: input.platform,
        name: input.name ?? '',
        keywords: input.keywords ?? [],
        matchType: input.matchType ?? 'contains',
        sourceAccounts: input.sourceAccounts ?? [],
        sourceGroups: input.sourceGroups ?? [],
        sourceSenderUids: input.sourceSenderUids ?? [],
        sourceSenderNames: input.sourceSenderNames ?? [],
        ingestSources: input.ingestSources ?? DEFAULT_RULE_INGEST_SOURCES,
        enabled: input.enabled === false ? 0 : 1,
        createdBy: input.createdBy ?? 'admin',
        createdAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .returning({ id: monitorRules.id })
      .execute();
    await this.db
      .insert(monitorRuleDestinations)
      .values(
        destinations.map((destination) => ({
          ownerUserId: input.ownerUserId,
          platform: input.platform,
          ruleId: row.id,
          targetId: destination.targetId,
          template: destination.template ?? '',
          pushStrategy: destination.pushStrategy ?? {},
          enabled: destination.enabled === false ? 0 : 1,
          createdAt: nowEpochSql,
          updatedAt: nowEpochSql,
        })),
      )
      .execute();
    return row;
  }

  async listRules(
    filters: {
      id?: number;
      platform?: string;
      channelConfigId?: number;
      targetId?: number;
      enabled?: boolean;
      q?: string;
      limit?: number;
      offset?: number;
      ownerUserId?: string;
    } = {},
  ): Promise<RuleWithDestinations[]> {
    const where: SQL[] = [];
    if (filters.id != null) where.push(eq(monitorRules.id, filters.id));
    if (filters.platform) where.push(eq(monitorRules.platform, filters.platform));
    if (filters.ownerUserId) where.push(eq(monitorRules.ownerUserId, filters.ownerUserId));
    if (filters.channelConfigId != null)
      where.push(sql`exists (
      select 1 from ${monitorRuleDestinations} destination
      inner join ${pushTargets} target on target.id = destination.target_id
      where destination.rule_id = ${monitorRules.id}
        and target.channel_config_id = ${filters.channelConfigId}
    )`);
    if (filters.targetId != null)
      where.push(sql`exists (
      select 1 from ${monitorRuleDestinations} destination
      where destination.rule_id = ${monitorRules.id}
        and destination.target_id = ${filters.targetId}
    )`);
    if (filters.enabled != null) where.push(eq(monitorRules.enabled, filters.enabled ? 1 : 0));
    if (filters.q?.trim()) {
      const q: string = `%${filters.q.trim()}%`;
      where.push(sql`(${monitorRules.name} ilike ${q} or ${monitorRules.keywords}::text ilike ${q} or exists (
        select 1 from ${monitorRuleDestinations} destination
        inner join ${pushTargets} target on target.id = destination.target_id
        where destination.rule_id = ${monitorRules.id} and target.chat_id ilike ${q}
      ))`);
    }

    const rows: (typeof monitorRules.$inferSelect & { hitCount: number })[] = await this.db
      .select({
        id: monitorRules.id,
        ownerUserId: monitorRules.ownerUserId,
        platform: monitorRules.platform,
        name: monitorRules.name,
        keywords: monitorRules.keywords,
        matchType: monitorRules.matchType,
        sourceAccounts: monitorRules.sourceAccounts,
        sourceGroups: monitorRules.sourceGroups,
        sourceSenderUids: monitorRules.sourceSenderUids,
        sourceSenderNames: monitorRules.sourceSenderNames,
        ingestSources: monitorRules.ingestSources,
        enabled: monitorRules.enabled,
        createdBy: monitorRules.createdBy,
        createdAt: monitorRules.createdAt,
        updatedAt: monitorRules.updatedAt,
        hitCount: sql<number>`count(${ruleHits.id})::int`,
      })
      .from(monitorRules)
      .leftJoin(ruleHits, eq(ruleHits.ruleId, monitorRules.id))
      .where(where.length ? and(...where) : undefined)
      .groupBy(
        monitorRules.id,
        monitorRules.platform,
        monitorRules.name,
        monitorRules.keywords,
        monitorRules.matchType,
        monitorRules.sourceAccounts,
        monitorRules.sourceGroups,
        monitorRules.sourceSenderUids,
        monitorRules.sourceSenderNames,
        monitorRules.ingestSources,
        monitorRules.enabled,
        monitorRules.createdBy,
        monitorRules.createdAt,
        monitorRules.updatedAt,
      )
      .orderBy(desc(monitorRules.createdAt), desc(monitorRules.id))
      .limit(filters.limit ?? 200)
      .offset(filters.offset ?? 0)
      .execute();
    return this.withRuleDestinations(rows) as Promise<RuleWithDestinations[]>;
  }

  private async withRuleDestinations<T extends { id: number }>(
    rows: T[],
  ): Promise<Array<T & { destinations: RuleDestination[] }>> {
    if (rows.length === 0) return [];
    const destinationRows = (await this.db
      .select({
        id: monitorRuleDestinations.id,
        ruleId: monitorRuleDestinations.ruleId,
        targetId: monitorRuleDestinations.targetId,
        platform: monitorRuleDestinations.platform,
        channelConfigId: pushTargets.channelConfigId,
        targetChat: pushTargets.chatId,
        targetEnabled: pushTargets.enabled,
        enabled: monitorRuleDestinations.enabled,
        template: monitorRuleDestinations.template,
        pushStrategy: monitorRuleDestinations.pushStrategy,
      })
      .from(monitorRuleDestinations)
      .innerJoin(pushTargets, eq(pushTargets.id, monitorRuleDestinations.targetId))
      .where(
        inArray(
          monitorRuleDestinations.ruleId,
          rows.map((row) => row.id),
        ),
      )
      .orderBy(asc(pushTargets.channelConfigId), asc(pushTargets.chatId), asc(monitorRuleDestinations.id))
      .execute()) as Array<RuleDestination & { ruleId: number }>;
    const destinationsByRule = new Map<number, RuleDestination[]>();
    for (const { ruleId, ...destination } of destinationRows) {
      const entries: RuleDestination[] = destinationsByRule.get(ruleId) ?? [];
      entries.push(destination);
      destinationsByRule.set(ruleId, entries);
    }
    return rows.map((row) => {
      const destinations: RuleDestination[] = destinationsByRule.get(row.id) ?? [];
      return {
        ...row,
        destinations,
      };
    });
  }

  async listEnabledRulesForMatcher(ownerUserId?: string): Promise<MatcherRule[]> {
    const allRules: MatcherRule[] = [];
    for (let offset: number = 0; ; offset += MATCHER_RULE_PAGE_SIZE) {
      const page: (typeof monitorRules.$inferSelect)[] = await this.db
        .select()
        .from(monitorRules)
        .where(
          and(
            eq(monitorRules.enabled, 1),
            ownerUserId ? eq(monitorRules.ownerUserId, ownerUserId) : undefined,
          ),
        )
        .orderBy(desc(monitorRules.createdAt), desc(monitorRules.id))
        .limit(MATCHER_RULE_PAGE_SIZE)
        .offset(offset)
        .execute();
      allRules.push(...((await this.withRuleDestinations(page)) as MatcherRule[]));
      if (page.length < MATCHER_RULE_PAGE_SIZE) return allRules;
    }
  }

  async listRulesForChat(scope: {
    ownerUserId?: string;
    platform: string;
    channelConfigId: number;
    chatId: string;
  }): Promise<RuleWithDestinations[]> {
    const rows: RuleWithDestinations[] = await this.listRules({
      ownerUserId: scope.ownerUserId,
      platform: scope.platform,
      channelConfigId: scope.channelConfigId,
      limit: 500,
    });
    return rows.filter((row) =>
      row.destinations.some(
        (destination) =>
          destination.channelConfigId === scope.channelConfigId && destination.targetChat === scope.chatId,
      ),
    );
  }

  async getRuleForChat(scope: {
    ownerUserId?: string;
    platform: string;
    channelConfigId: number;
    chatId: string;
    ruleId: number;
  }): Promise<RuleWithDestinations | undefined> {
    const rows: RuleWithDestinations[] = await this.listRulesForChat(scope);
    return rows.find((row) => row.id === scope.ruleId);
  }

  async updateRule(
    id: number,
    patch: Partial<Omit<RuleInput, 'platform' | 'channelConfigId' | 'createdBy' | 'ownerUserId'>>,
    ownerUserId: string,
  ): Promise<boolean> {
    assertRuleKeywords(patch.keywords, patch.matchType);
    assertIngestSources(patch.ingestSources);
    const [current]: Pick<
      typeof monitorRules.$inferSelect,
      'platform' | 'keywords' | 'sourceSenderUids' | 'sourceSenderNames'
    >[] = await this.db
      .select({
        platform: monitorRules.platform,
        keywords: monitorRules.keywords,
        sourceSenderUids: monitorRules.sourceSenderUids,
        sourceSenderNames: monitorRules.sourceSenderNames,
      })
      .from(monitorRules)
      .where(and(eq(monitorRules.id, id), eq(monitorRules.ownerUserId, ownerUserId)))
      .limit(1);
    if (!current) return false;

    // Patches are partial (enable/disable toggles send only `enabled`), so the
    // no-condition check runs on the merged state, and only when the patch
    // actually touches a condition field.
    if (
      patch.keywords !== undefined ||
      patch.sourceSenderUids !== undefined ||
      patch.sourceSenderNames !== undefined
    ) {
      // The jsonb columns come back as `unknown`; coerce defensively.
      const asArray = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
      assertRuleHasCondition(
        patch.keywords ?? asArray(current.keywords),
        patch.sourceSenderUids ?? asArray(current.sourceSenderUids),
        patch.sourceSenderNames ?? asArray(current.sourceSenderNames),
      );
    }
    const update: Record<string, unknown> = { updatedAt: nowEpochSql };
    if (patch.name !== undefined) update.name = patch.name;
    if (patch.keywords !== undefined) update.keywords = patch.keywords;
    if (patch.matchType !== undefined) update.matchType = patch.matchType;
    if (patch.sourceAccounts !== undefined) update.sourceAccounts = patch.sourceAccounts;
    if (patch.sourceGroups !== undefined) update.sourceGroups = patch.sourceGroups;
    if (patch.sourceSenderUids !== undefined) update.sourceSenderUids = patch.sourceSenderUids;
    if (patch.sourceSenderNames !== undefined) update.sourceSenderNames = patch.sourceSenderNames;
    if (patch.ingestSources !== undefined) update.ingestSources = patch.ingestSources;
    if (patch.enabled !== undefined) update.enabled = patch.enabled ? 1 : 0;
    await this.assertSourceAccounts(ownerUserId, patch.sourceAccounts);
    const replacesDestinations: boolean =
      patch.targetId !== undefined || patch.targetIds !== undefined || patch.destinations !== undefined;
    const destinationInputs: RuleDestinationInput[] = replacesDestinations
      ? this.destinationInputs(patch)
      : [];
    if (replacesDestinations)
      await this.assertDestinationScopes(destinationInputs, current.platform, ownerUserId);

    return this.db.transaction(async (tx) => {
      const rows: { id: number }[] = await tx
        .update(monitorRules)
        .set(update)
        .where(and(eq(monitorRules.id, id), eq(monitorRules.ownerUserId, ownerUserId)))
        .returning({ id: monitorRules.id });
      if (!rows.length) return false;

      if (replacesDestinations) {
        const existing: (typeof monitorRuleDestinations.$inferSelect)[] = await tx
          .select()
          .from(monitorRuleDestinations)
          .where(eq(monitorRuleDestinations.ruleId, id));
        const existingByTarget: Map<
          number,
          {
            id: number;
            ownerUserId: string;
            platform: string;
            ruleId: number;
            targetId: number;
            template: string;
            pushStrategy: unknown;
            enabled: number;
            createdAt: number;
            updatedAt: number;
          }
        > = new Map(existing.map((destination) => [destination.targetId, destination]));
        const targetIds: number[] = destinationInputs.map((destination) => destination.targetId);
        await tx
          .delete(monitorRuleDestinations)
          .where(
            and(
              eq(monitorRuleDestinations.ruleId, id),
              notInArray(monitorRuleDestinations.targetId, targetIds),
            ),
          );
        for (const destination of destinationInputs) {
          const previous: ReturnType<typeof existingByTarget.get> = existingByTarget.get(
            destination.targetId,
          );
          await tx
            .insert(monitorRuleDestinations)
            .values({
              ownerUserId,
              platform: current.platform,
              ruleId: id,
              targetId: destination.targetId,
              template: destination.template ?? previous?.template ?? '',
              pushStrategy: destination.pushStrategy ?? previous?.pushStrategy ?? {},
              enabled:
                destination.enabled === undefined ? (previous?.enabled ?? 1) : destination.enabled ? 1 : 0,
              createdAt: previous?.createdAt ?? nowEpochSql,
              updatedAt: nowEpochSql,
            })
            .onConflictDoUpdate({
              target: [monitorRuleDestinations.ruleId, monitorRuleDestinations.targetId],
              set: {
                template: destination.template ?? previous?.template ?? '',
                pushStrategy: destination.pushStrategy ?? previous?.pushStrategy ?? {},
                enabled:
                  destination.enabled === undefined ? (previous?.enabled ?? 1) : destination.enabled ? 1 : 0,
                updatedAt: nowEpochSql,
              },
            });
        }
      } else if (patch.template !== undefined || patch.pushStrategy !== undefined) {
        await tx
          .update(monitorRuleDestinations)
          .set({
            ...(patch.template === undefined ? {} : { template: patch.template }),
            ...(patch.pushStrategy === undefined ? {} : { pushStrategy: patch.pushStrategy }),
            updatedAt: nowEpochSql,
          })
          .where(eq(monitorRuleDestinations.ruleId, id));
      }
      return true;
    });
  }

  async deleteRule(id: number, ownerUserId: string): Promise<boolean> {
    const rows: { id: number }[] = await this.db
      .delete(monitorRules)
      .where(and(eq(monitorRules.id, id), eq(monitorRules.ownerUserId, ownerUserId)))
      .returning({ id: monitorRules.id });
    return rows.length > 0;
  }

  async recordRuleHits(
    entries: Array<{
      ruleId: number;
      accountId: string;
      groupId: string;
      messageId: string;
      matchedKeyword: string;
      messageTime?: number;
      senderUid?: string;
      senderName?: string;
    }>,
  ): Promise<Map<string, number>> {
    const hitIds = new Map<string, number>();
    if (entries.length === 0) return hitIds;
    const rows: Pick<typeof ruleHits.$inferSelect, 'id' | 'ruleId' | 'messageId' | 'matchedKeyword'>[] =
      await this.db
        .insert(ruleHits)
        .values(
          entries.map((entry) => ({
            ruleId: entry.ruleId,
            accountId: entry.accountId,
            groupId: entry.groupId,
            messageId: entry.messageId,
            matchedKeyword: entry.matchedKeyword,
            messageTime: entry.messageTime ?? null,
            senderUid: entry.senderUid ?? null,
            senderName: entry.senderName ?? null,
            createdAt: nowEpochSql,
          })),
        )
        .onConflictDoNothing({
          target: [
            ruleHits.ruleId,
            ruleHits.accountId,
            ruleHits.groupId,
            ruleHits.messageId,
            ruleHits.matchedKeyword,
          ],
        })
        .returning({
          id: ruleHits.id,
          ruleId: ruleHits.ruleId,
          messageId: ruleHits.messageId,
          matchedKeyword: ruleHits.matchedKeyword,
        })
        .execute();
    for (const row of rows) hitIds.set(`${row.ruleId}\0${row.messageId}\0${row.matchedKeyword}`, row.id);
    return hitIds;
  }

  async insertPushJobs(
    jobs: Array<{
      ownerUserId: string;
      alertEventId: number;
      platform: string;
      channelConfigId: number;
      ruleId: number;
      destinationId?: number;
      targetChat: string;
      ruleHitIds: number[];
      alertJson: string;
      template?: string;
    }>,
  ): Promise<void> {
    if (jobs.length === 0) return;
    // Compatibility for internal callers that still describe a job by the
    // immutable delivery snapshot. Resolve it to the durable destination so
    // deduplication and route-level statistics remain correct.
    const ruleIds: number[] = [
      ...new Set(jobs.filter((job) => job.destinationId == null).map((job) => job.ruleId)),
    ];
    const inferred = new Map<string, number>();
    if (ruleIds.length > 0) {
      const destinations: {
        id: number;
        ruleId: number;
        platform: string;
        channelConfigId: number;
        targetChat: string;
      }[] = await this.db
        .select({
          id: monitorRuleDestinations.id,
          ruleId: monitorRuleDestinations.ruleId,
          platform: monitorRuleDestinations.platform,
          channelConfigId: pushTargets.channelConfigId,
          targetChat: pushTargets.chatId,
        })
        .from(monitorRuleDestinations)
        .innerJoin(pushTargets, eq(pushTargets.id, monitorRuleDestinations.targetId))
        .where(inArray(monitorRuleDestinations.ruleId, ruleIds));
      for (const destination of destinations) {
        inferred.set(
          `${destination.ruleId}\0${destination.platform}\0${destination.channelConfigId}\0${destination.targetChat}`,
          destination.id,
        );
      }
    }
    const resolvedJobs: {
      destinationId: number;
      ownerUserId: string;
      alertEventId: number;
      platform: string;
      channelConfigId: number;
      ruleId: number;
      targetChat: string;
      ruleHitIds: number[];
      alertJson: string;
      template?: string;
    }[] = jobs.map((job) => {
      const destinationId: number | undefined =
        job.destinationId ??
        inferred.get(`${job.ruleId}\0${job.platform}\0${job.channelConfigId}\0${job.targetChat}`);
      if (destinationId == null) {
        throw new Error(`push job destination could not be resolved for rule ${job.ruleId}`);
      }
      return { ...job, destinationId };
    });
    await this.db
      .insert(pushJobs)
      .values(
        resolvedJobs.map((job) => ({
          ownerUserId: job.ownerUserId,
          alertEventId: job.alertEventId,
          platform: job.platform,
          channelConfigId: job.channelConfigId,
          ruleId: job.ruleId,
          destinationId: job.destinationId,
          targetChat: job.targetChat,
          ruleHitIds: job.ruleHitIds,
          alertJson: job.alertJson,
          template: job.template,
          status: 'queued',
          attempts: 0,
          createdAt: nowEpochSql,
          updatedAt: nowEpochSql,
        })),
      )
      .onConflictDoNothing({
        target: [pushJobs.alertEventId, pushJobs.destinationId],
      })
      .execute();
  }

  async claimPushJobs(platform: string, limit: number): Promise<Array<typeof pushJobs.$inferSelect>> {
    const staleEpoch: SQL<unknown> = sql`${nowEpochSql} - 900`;
    // A process may die after an external send starts. Active channels can
    // retry stale work; archived channels cannot, so retire their abandoned
    // jobs instead of leaving them permanently visible as in progress.
    await this.db
      .update(pushJobs)
      .set({
        status: 'cancelled',
        lastError: 'notification channel unavailable after delivery timeout',
        claimedAt: null,
        claimToken: null,
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          eq(pushJobs.platform, platform),
          eq(pushJobs.status, 'delivering'),
          sql`${pushJobs.claimedAt} IS NOT NULL AND ${pushJobs.claimedAt} <= ${staleEpoch}`,
          sql`NOT EXISTS (
          SELECT 1 FROM notification_channels channel
          WHERE channel.platform = ${pushJobs.platform}
            AND channel.channel_config_id = ${pushJobs.channelConfigId}
            AND channel.owner_user_id = ${pushJobs.ownerUserId}
            AND channel.enabled = 1
            AND channel.deleted_at IS NULL
        )`,
        ),
      )
      .execute();
    return this.db
      .update(pushJobs)
      .set({
        status: 'sending',
        claimedAt: nowEpochSql,
        claimToken: sql`md5(random()::text || clock_timestamp()::text || ${pushJobs.id}::text)`,
      })
      .where(
        sql`id IN (
        SELECT id FROM ${pushJobs}
        WHERE platform = ${platform}
          AND EXISTS (
            SELECT 1 FROM notification_channels channel
            WHERE channel.platform = push_jobs.platform
              AND channel.channel_config_id = push_jobs.channel_config_id
              AND channel.owner_user_id = push_jobs.owner_user_id
              AND channel.enabled = 1
              AND channel.deleted_at IS NULL
          )
          AND (
            (status IN ('queued', 'failed') AND (next_retry_at IS NULL OR next_retry_at <= ${nowEpochSql}))
            OR (status IN ('sending', 'delivering') AND claimed_at IS NOT NULL AND claimed_at <= ${staleEpoch})
          )
        ORDER BY created_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )`,
      )
      .returning()
      .execute();
  }

  async beginPushJobDelivery(input: {
    id: number;
    platform: string;
    channelConfigId: number;
    ownerUserId: string;
    claimToken: string;
  }): Promise<boolean> {
    await lockNotificationChannel(this.db, input.platform, input.channelConfigId);
    const [updated]: { id: number }[] = await this.db
      .update(pushJobs)
      .set({ status: 'delivering', updatedAt: nowEpochSql })
      .where(
        and(
          eq(pushJobs.id, input.id),
          eq(pushJobs.platform, input.platform),
          eq(pushJobs.channelConfigId, input.channelConfigId),
          eq(pushJobs.ownerUserId, input.ownerUserId),
          eq(pushJobs.status, 'sending'),
          eq(pushJobs.claimToken, input.claimToken),
          sql`EXISTS (
          SELECT 1 FROM notification_channels channel
          WHERE channel.platform = ${pushJobs.platform}
            AND channel.channel_config_id = ${pushJobs.channelConfigId}
            AND channel.owner_user_id = ${pushJobs.ownerUserId}
            AND channel.enabled = 1
            AND channel.deleted_at IS NULL
        )`,
        ),
      )
      .returning({ id: pushJobs.id });
    return Boolean(updated);
  }

  async markPushJobSent(id: number, claimToken: string): Promise<boolean> {
    const [updated]: { id: number }[] = await this.db
      .update(pushJobs)
      .set({
        status: 'sent',
        sentAt: nowEpochSql,
        nextRetryAt: null,
        lastError: null,
        claimedAt: null,
        claimToken: null,
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          eq(pushJobs.id, id),
          inArray(pushJobs.status, ['sending', 'delivering']),
          eq(pushJobs.claimToken, claimToken),
        ),
      )
      .returning({ id: pushJobs.id });
    return Boolean(updated);
  }

  async markPushJobFailed(
    id: number,
    claimToken: string,
    error: string,
    nextRetryDelaySec: number,
  ): Promise<boolean> {
    const [updated]: { id: number }[] = await this.db
      .update(pushJobs)
      .set({
        status: 'failed',
        attempts: sql`${pushJobs.attempts} + 1`,
        nextRetryAt: sql`${nowEpochSql} + ${nextRetryDelaySec}`,
        lastError: error,
        claimedAt: null,
        claimToken: null,
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          eq(pushJobs.id, id),
          inArray(pushJobs.status, ['sending', 'delivering']),
          eq(pushJobs.claimToken, claimToken),
        ),
      )
      .returning({ id: pushJobs.id });
    return Boolean(updated);
  }

  async markPushJobDead(id: number, claimToken: string, error: string): Promise<boolean> {
    const [updated]: { id: number }[] = await this.db
      .update(pushJobs)
      .set({
        status: 'dead',
        lastError: error,
        claimedAt: null,
        claimToken: null,
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          eq(pushJobs.id, id),
          inArray(pushJobs.status, ['sending', 'delivering']),
          eq(pushJobs.claimToken, claimToken),
        ),
      )
      .returning({ id: pushJobs.id });
    return Boolean(updated);
  }

  async cancelPushJobs(platform: string, channelConfigId: number, ownerUserId?: string): Promise<void> {
    await this.db
      .update(pushJobs)
      .set({ status: 'cancelled', updatedAt: nowEpochSql })
      .where(
        and(
          eq(pushJobs.platform, platform),
          eq(pushJobs.channelConfigId, channelConfigId),
          ownerUserId ? eq(pushJobs.ownerUserId, ownerUserId) : undefined,
          sql`status IN ('queued', 'failed')`,
        ),
      )
      .execute();
  }

  async listRecentPushJobs(
    filters: {
      from?: number;
      to?: number;
      ruleId?: number;
      platform?: string;
      channelConfigId?: number;
      status?: string;
      limit?: number;
      offset?: number;
      ownerUserId?: string;
    } = {},
  ): Promise<Array<typeof pushJobs.$inferSelect>> {
    const where: SQL[] = [];
    if (filters.from != null) where.push(sql`${pushJobs.createdAt} >= ${filters.from}`);
    if (filters.to != null) where.push(sql`${pushJobs.createdAt} <= ${filters.to}`);
    if (filters.ruleId != null) where.push(eq(pushJobs.ruleId, filters.ruleId));
    if (filters.platform) where.push(eq(pushJobs.platform, filters.platform));
    if (filters.ownerUserId) where.push(eq(pushJobs.ownerUserId, filters.ownerUserId));
    if (filters.channelConfigId != null) where.push(eq(pushJobs.channelConfigId, filters.channelConfigId));
    if (filters.status) where.push(eq(pushJobs.status, filters.status));
    return this.db
      .select()
      .from(pushJobs)
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(pushJobs.createdAt), desc(pushJobs.id))
      .limit(filters.limit ?? 50)
      .offset(filters.offset ?? 0)
      .execute();
  }

  async countTodayPushesForChat(scope: {
    platform: string;
    channelConfigId: number;
    chatId: string;
    todayStart: number;
  }): Promise<number> {
    const rows: { count: number }[] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(pushJobs)
      .where(
        and(
          eq(pushJobs.platform, scope.platform),
          eq(pushJobs.channelConfigId, scope.channelConfigId),
          eq(pushJobs.targetChat, scope.chatId),
          sql`${pushJobs.createdAt} >= ${scope.todayStart}`,
        ),
      )
      .execute();
    return Number(rows[0]?.count ?? 0);
  }

  /** Latest queued/sending/sent activity for one delivery route. */
  async getLastPushActivityAtForDestination(destinationId: number): Promise<number | undefined> {
    const rows: { activityAt: number }[] = await this.db
      .select({ activityAt: sql<number>`coalesce(${pushJobs.sentAt}, ${pushJobs.createdAt})` })
      .from(pushJobs)
      .where(
        and(
          eq(pushJobs.destinationId, destinationId),
          sql`${pushJobs.status} in ('queued', 'sending', 'delivering', 'sent')`,
        ),
      )
      .orderBy(desc(sql`coalesce(${pushJobs.sentAt}, ${pushJobs.createdAt})`))
      .limit(1)
      .execute();
    return rows[0]?.activityAt ?? undefined;
  }

  async countPushesForDestinationSince(destinationId: number, since: number): Promise<number> {
    const rows: { count: number }[] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(pushJobs)
      .where(
        and(
          eq(pushJobs.destinationId, destinationId),
          sql`${pushJobs.createdAt} >= ${since}`,
          sql`${pushJobs.status} <> 'cancelled'`,
        ),
      )
      .execute();
    return Number(rows[0]?.count ?? 0);
  }

  async listChatStats(
    filters: {
      ownerUserId?: string;
      from?: number;
      to?: number;
      platform?: string;
      channelConfigId?: number;
      chatId?: string;
    } = {},
  ): Promise<ChatStatsRow[]> {
    const targetWhere: SQL[] = [];
    if (filters.ownerUserId) targetWhere.push(eq(pushTargets.ownerUserId, filters.ownerUserId));
    if (filters.platform) targetWhere.push(eq(pushTargets.platform, filters.platform));
    if (filters.channelConfigId != null)
      targetWhere.push(eq(pushTargets.channelConfigId, filters.channelConfigId));
    if (filters.chatId) targetWhere.push(eq(pushTargets.chatId, filters.chatId));

    const hitWhere: SQL<unknown>[] = ruleHitTimeFilters(filters);
    if (filters.ownerUserId) hitWhere.push(eq(monitorRules.ownerUserId, filters.ownerUserId));
    if (filters.platform) hitWhere.push(eq(monitorRules.platform, filters.platform));
    if (filters.channelConfigId != null)
      hitWhere.push(eq(pushTargets.channelConfigId, filters.channelConfigId));
    if (filters.chatId) hitWhere.push(eq(pushTargets.chatId, filters.chatId));
    const hitsSubquery = this.db
      .select({
        targetId: monitorRuleDestinations.targetId,
        hitCount: sql<number>`count(${ruleHits.id})::int`.as('hit_count'),
      })
      .from(ruleHits)
      .innerJoin(monitorRules, eq(monitorRules.id, ruleHits.ruleId))
      .innerJoin(monitorRuleDestinations, eq(monitorRuleDestinations.ruleId, monitorRules.id))
      .innerJoin(pushTargets, eq(pushTargets.id, monitorRuleDestinations.targetId))
      .where(hitWhere.length ? and(...hitWhere) : undefined)
      .groupBy(monitorRuleDestinations.targetId)
      .as('chat_hits') satisfies SQLWrapper;

    const pushWhere: SQL<unknown>[] = pushJobTimeFilters(filters);
    if (filters.ownerUserId) pushWhere.push(eq(pushJobs.ownerUserId, filters.ownerUserId));
    if (filters.platform) pushWhere.push(eq(pushJobs.platform, filters.platform));
    if (filters.channelConfigId != null)
      pushWhere.push(eq(pushJobs.channelConfigId, filters.channelConfigId));
    if (filters.chatId) pushWhere.push(eq(pushJobs.targetChat, filters.chatId));
    const pushesSubquery = this.db
      .select({
        targetId: monitorRuleDestinations.targetId,
        pushCount: sql<number>`count(${pushJobs.id})::int`.as('push_count'),
        sentCount: sql<number>`count(*) filter (where ${pushJobs.status} = 'sent')::int`.as('sent_count'),
        failedCount: sql<number>`count(*) filter (where ${pushJobs.status} in ('failed', 'dead'))::int`.as(
          'failed_count',
        ),
        deadCount: sql<number>`count(*) filter (where ${pushJobs.status} = 'dead')::int`.as('dead_count'),
      })
      .from(pushJobs)
      .innerJoin(monitorRuleDestinations, eq(monitorRuleDestinations.id, pushJobs.destinationId))
      .where(pushWhere.length ? and(...pushWhere) : undefined)
      .groupBy(monitorRuleDestinations.targetId)
      .as('chat_pushes') satisfies SQLWrapper;

    const rows: {
      targetId: number;
      platform: string;
      channelConfigId: number;
      chatId: string;
      chatType: string;
      displayName: string;
      targetEnabled: number;
      ruleCount: number;
      hitCount: number;
      pushCount: number;
      sentCount: number;
      failedCount: number;
      deadCount: number;
    }[] = await this.db
      .select({
        targetId: pushTargets.id,
        platform: pushTargets.platform,
        channelConfigId: pushTargets.channelConfigId,
        chatId: pushTargets.chatId,
        chatType: pushTargets.chatType,
        displayName: pushTargets.displayName,
        targetEnabled: pushTargets.enabled,
        ruleCount: sql<number>`count(distinct ${monitorRules.id})::int`,
        hitCount: sql<number>`coalesce(${hitsSubquery.hitCount}, 0)::int`,
        pushCount: sql<number>`coalesce(${pushesSubquery.pushCount}, 0)::int`,
        sentCount: sql<number>`coalesce(${pushesSubquery.sentCount}, 0)::int`,
        failedCount: sql<number>`coalesce(${pushesSubquery.failedCount}, 0)::int`,
        deadCount: sql<number>`coalesce(${pushesSubquery.deadCount}, 0)::int`,
      })
      .from(pushTargets)
      .leftJoin(monitorRuleDestinations, eq(monitorRuleDestinations.targetId, pushTargets.id))
      .leftJoin(monitorRules, eq(monitorRules.id, monitorRuleDestinations.ruleId))
      .leftJoin(hitsSubquery, eq(hitsSubquery.targetId, pushTargets.id))
      .leftJoin(pushesSubquery, eq(pushesSubquery.targetId, pushTargets.id))
      .where(targetWhere.length ? and(...targetWhere) : undefined)
      .groupBy(
        pushTargets.id,
        pushTargets.platform,
        pushTargets.channelConfigId,
        pushTargets.chatId,
        pushTargets.chatType,
        pushTargets.displayName,
        pushTargets.enabled,
        hitsSubquery.hitCount,
        pushesSubquery.pushCount,
        pushesSubquery.sentCount,
        pushesSubquery.failedCount,
        pushesSubquery.deadCount,
      )
      .orderBy(asc(pushTargets.platform), asc(pushTargets.channelConfigId), asc(pushTargets.chatId))
      .execute();
    return rows as ChatStatsRow[];
  }

  async listRuleStats(
    filters: {
      ownerUserId?: string;
      from?: number;
      to?: number;
      platform?: string;
      channelConfigId?: number;
      chatId?: string;
    } = {},
  ): Promise<RuleStatsRow[]> {
    const where: SQL[] = [];
    if (filters.ownerUserId) where.push(eq(monitorRules.ownerUserId, filters.ownerUserId));
    if (filters.platform) where.push(eq(monitorRules.platform, filters.platform));
    if (filters.channelConfigId != null) where.push(eq(pushTargets.channelConfigId, filters.channelConfigId));
    if (filters.chatId) where.push(eq(pushTargets.chatId, filters.chatId));

    const hitWhere: SQL<unknown>[] = ruleHitTimeFilters(filters);
    if (filters.ownerUserId) hitWhere.push(eq(monitorRules.ownerUserId, filters.ownerUserId));
    if (filters.platform) hitWhere.push(eq(monitorRules.platform, filters.platform));
    const hitsSubquery = this.db
      .select({
        ruleId: ruleHits.ruleId,
        hitCount: sql<number>`count(${ruleHits.id})::int`.as('hit_count'),
      })
      .from(ruleHits)
      .innerJoin(monitorRules, eq(monitorRules.id, ruleHits.ruleId))
      .where(hitWhere.length ? and(...hitWhere) : undefined)
      .groupBy(ruleHits.ruleId)
      .as('rule_hits_stats') satisfies SQLWrapper;

    const pushWhere: SQL<unknown>[] = pushJobTimeFilters(filters);
    if (filters.ownerUserId) pushWhere.push(eq(pushJobs.ownerUserId, filters.ownerUserId));
    if (filters.platform) pushWhere.push(eq(pushJobs.platform, filters.platform));
    if (filters.channelConfigId != null)
      pushWhere.push(eq(pushJobs.channelConfigId, filters.channelConfigId));
    if (filters.chatId) pushWhere.push(eq(pushJobs.targetChat, filters.chatId));
    const pushesSubquery = this.db
      .select({
        ruleId: pushJobs.ruleId,
        destinationId: pushJobs.destinationId,
        pushCount: sql<number>`count(${pushJobs.id})::int`.as('push_count'),
        sentCount: sql<number>`count(*) filter (where ${pushJobs.status} = 'sent')::int`.as('sent_count'),
        failedCount: sql<number>`count(*) filter (where ${pushJobs.status} in ('failed', 'dead'))::int`.as(
          'failed_count',
        ),
        deadCount: sql<number>`count(*) filter (where ${pushJobs.status} = 'dead')::int`.as('dead_count'),
      })
      .from(pushJobs)
      .where(pushWhere.length ? and(...pushWhere) : undefined)
      .groupBy(pushJobs.ruleId, pushJobs.destinationId)
      .as('rule_push_stats') satisfies SQLWrapper;

    const rows: {
      ruleId: number;
      targetId: number;
      platform: string;
      channelConfigId: number;
      chatId: string;
      ruleName: string;
      matchType: string;
      enabled: number;
      keywords: unknown;
      hitCount: number;
      pushCount: number;
      sentCount: number;
      failedCount: number;
      deadCount: number;
    }[] = await this.db
      .select({
        ruleId: monitorRules.id,
        targetId: monitorRuleDestinations.targetId,
        platform: monitorRules.platform,
        channelConfigId: pushTargets.channelConfigId,
        chatId: pushTargets.chatId,
        ruleName: monitorRules.name,
        matchType: monitorRules.matchType,
        enabled: monitorRules.enabled,
        keywords: monitorRules.keywords,
        hitCount: sql<number>`coalesce(${hitsSubquery.hitCount}, 0)::int`,
        pushCount: sql<number>`coalesce(${pushesSubquery.pushCount}, 0)::int`,
        sentCount: sql<number>`coalesce(${pushesSubquery.sentCount}, 0)::int`,
        failedCount: sql<number>`coalesce(${pushesSubquery.failedCount}, 0)::int`,
        deadCount: sql<number>`coalesce(${pushesSubquery.deadCount}, 0)::int`,
      })
      .from(monitorRules)
      .innerJoin(monitorRuleDestinations, eq(monitorRuleDestinations.ruleId, monitorRules.id))
      .innerJoin(pushTargets, eq(pushTargets.id, monitorRuleDestinations.targetId))
      .leftJoin(hitsSubquery, eq(hitsSubquery.ruleId, monitorRules.id))
      .leftJoin(
        pushesSubquery,
        and(
          eq(pushesSubquery.ruleId, monitorRules.id),
          eq(pushesSubquery.destinationId, monitorRuleDestinations.id),
        ),
      )
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(monitorRules.createdAt), desc(monitorRules.id))
      .execute();
    return rows as RuleStatsRow[];
  }

  async listKeywordStats(
    filters: {
      ownerUserId?: string;
      from?: number;
      to?: number;
      platform?: string;
      channelConfigId?: number;
      chatId?: string;
    } = {},
  ): Promise<KeywordStatsRow[]> {
    const where: SQL[] = [sql`${ruleHits.matchedKeyword} <> ''`];
    if (filters.ownerUserId) where.push(eq(monitorRules.ownerUserId, filters.ownerUserId));
    if (filters.from != null) where.push(sql`${ruleHits.createdAt} >= ${filters.from}`);
    if (filters.to != null) where.push(sql`${ruleHits.createdAt} <= ${filters.to}`);
    if (filters.platform) where.push(eq(monitorRules.platform, filters.platform));
    if (filters.channelConfigId != null) where.push(eq(pushTargets.channelConfigId, filters.channelConfigId));
    if (filters.chatId) where.push(eq(pushTargets.chatId, filters.chatId));

    const rows: {
      keyword: string;
      platform: string;
      channelConfigId: number;
      ruleCount: number;
      hitCount: number;
      pushCount: number;
      sentCount: number;
      failedCount: number;
      deadCount: number;
    }[] = await this.db
      .select({
        keyword: ruleHits.matchedKeyword,
        platform: monitorRules.platform,
        channelConfigId: pushTargets.channelConfigId,
        ruleCount: sql<number>`count(distinct ${ruleHits.ruleId})::int`,
        hitCount: sql<number>`count(distinct ${ruleHits.id})::int`,
        pushCount: sql<number>`count(distinct case when ${pushJobs.status} <> 'cancelled' then ${pushJobs.id} end)::int`,
        sentCount: sql<number>`count(distinct case when ${pushJobs.status} = 'sent' then ${pushJobs.id} end)::int`,
        failedCount: sql<number>`count(distinct case when ${pushJobs.status} in ('failed', 'dead') then ${pushJobs.id} end)::int`,
        deadCount: sql<number>`count(distinct case when ${pushJobs.status} = 'dead' then ${pushJobs.id} end)::int`,
      })
      .from(ruleHits)
      .innerJoin(monitorRules, eq(monitorRules.id, ruleHits.ruleId))
      .innerJoin(monitorRuleDestinations, eq(monitorRuleDestinations.ruleId, monitorRules.id))
      .innerJoin(pushTargets, eq(pushTargets.id, monitorRuleDestinations.targetId))
      .leftJoin(
        pushJobs,
        and(
          eq(pushJobs.destinationId, monitorRuleDestinations.id),
          sql`${ruleHits.id} = any(${pushJobs.ruleHitIds})`,
        ),
      )
      .where(where.length ? and(...where) : undefined)
      .groupBy(ruleHits.matchedKeyword, monitorRules.platform, pushTargets.channelConfigId)
      .orderBy(desc(sql`count(distinct ${ruleHits.id})`), asc(ruleHits.matchedKeyword))
      .execute();
    return rows as KeywordStatsRow[];
  }

  async listRecentPushFailures(
    filters: {
      ownerUserId?: string;
      from?: number;
      to?: number;
      platform?: string;
      channelConfigId?: number;
      chatId?: string;
      limit?: number;
    } = {},
  ): Promise<
    Array<{
      id: number;
      ruleId: number | null;
      platform: string;
      channelConfigId: number;
      targetChat: string;
      status: string;
      attempts: number;
      lastError: string | null;
      createdAt: number;
      updatedAt: number;
    }>
  > {
    const where: SQL[] = [sql`${pushJobs.status} in ('failed', 'dead')`];
    if (filters.ownerUserId) where.push(eq(pushJobs.ownerUserId, filters.ownerUserId));
    if (filters.from != null) where.push(sql`${pushJobs.createdAt} >= ${filters.from}`);
    if (filters.to != null) where.push(sql`${pushJobs.createdAt} <= ${filters.to}`);
    if (filters.platform) where.push(eq(pushJobs.platform, filters.platform));
    if (filters.channelConfigId != null) where.push(eq(pushJobs.channelConfigId, filters.channelConfigId));
    if (filters.chatId) where.push(eq(pushJobs.targetChat, filters.chatId));
    return this.db
      .select({
        id: pushJobs.id,
        ruleId: pushJobs.ruleId,
        platform: pushJobs.platform,
        channelConfigId: pushJobs.channelConfigId,
        targetChat: pushJobs.targetChat,
        status: pushJobs.status,
        attempts: pushJobs.attempts,
        lastError: pushJobs.lastError,
        createdAt: pushJobs.createdAt,
        updatedAt: pushJobs.updatedAt,
      })
      .from(pushJobs)
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(pushJobs.updatedAt), desc(pushJobs.id))
      .limit(filters.limit ?? 50)
      .execute();
  }

  async listRuleHitsForAdmin(
    ruleId: number,
    limit = 20,
    ownerUserId?: string,
    offset = 0,
  ): Promise<
    Array<{
      id: number;
      accountId: string;
      groupId: string;
      messageId: string;
      matchedKeyword: string;
      messageTime: number | null;
      senderUid: string | null;
      senderName: string | null;
      createdAt: number;
    }>
  > {
    return this.db
      .select({
        id: ruleHits.id,
        accountId: ruleHits.accountId,
        groupId: ruleHits.groupId,
        messageId: ruleHits.messageId,
        matchedKeyword: ruleHits.matchedKeyword,
        messageTime: ruleHits.messageTime,
        senderUid: ruleHits.senderUid,
        senderName: ruleHits.senderName,
        createdAt: ruleHits.createdAt,
      })
      .from(ruleHits)
      .innerJoin(monitorRules, eq(monitorRules.id, ruleHits.ruleId))
      .where(
        and(eq(ruleHits.ruleId, ruleId), ownerUserId ? eq(monitorRules.ownerUserId, ownerUserId) : undefined),
      )
      .orderBy(desc(ruleHits.createdAt), desc(ruleHits.id))
      .limit(limit)
      .offset(offset)
      .execute();
  }
}
