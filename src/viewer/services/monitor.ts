import type { ChatDatabase } from '../../db/index.js';
import {
  RuleSourceAccountScopeError,
  RuleTargetScopeError,
  type RuleWithDestinations,
} from '../../db/repo/rules.js';
import {
  parseRuleDraft,
  parseRulePatch,
  ruleConditionError,
  ruleKeywordsError,
} from '../../notify/rule-intake.js';
import { PG_INTEGER_MAX } from '../contracts/common.js';
import type {
  MonitorCreateBody,
  MonitorListQuery,
  MonitorPageQuery,
  MonitorPatchBody,
} from '../contracts/monitor.js';

export class MonitorRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

/** External adapter over the same intake and repository used by the admin UI. */
export class MonitorService {
  constructor(private readonly db: ChatDatabase) {}

  async listTargets(ownerUserId: string, query: MonitorListQuery) {
    const options: ReturnType<typeof listOptions> = listOptions(ownerUserId, query);
    const rows: Awaited<ReturnType<typeof this.db.targets.listTargets>> =
      await this.db.targets.listTargets(options);
    return monitorPage('targets', rows, query);
  }

  async listRules(ownerUserId: string, query: MonitorListQuery) {
    const options: ReturnType<typeof listOptions> = listOptions(ownerUserId, query);
    const rows: RuleWithDestinations[] = await this.db.rules.listRules(options);
    return monitorPage('rules', rows, query);
  }

  async get(id: number, ownerUserId: string): Promise<RuleWithDestinations> {
    if (!Number.isSafeInteger(id) || id < 1 || id > PG_INTEGER_MAX) throw ruleNotFound();
    const [rule]: RuleWithDestinations[] = await this.db.rules.listRules({ id, ownerUserId, limit: 1 });
    if (!rule) throw ruleNotFound();
    return rule;
  }

  async listHits(id: number, ownerUserId: string, query: MonitorPageQuery) {
    await this.get(id, ownerUserId);
    const { limit = 20, offset = 0 }: MonitorPageQuery = query;
    const rows: Awaited<ReturnType<typeof this.db.rules.listRuleHitsForAdmin>> =
      await this.db.rules.listRuleHitsForAdmin(id, limit + 1, ownerUserId, offset);
    return monitorPage('hits', rows, query);
  }

  async listPushJobs(id: number, ownerUserId: string, query: MonitorPageQuery) {
    await this.get(id, ownerUserId);
    const { limit = 20, offset = 0 }: MonitorPageQuery = query;
    const rows: Awaited<ReturnType<typeof this.db.rules.listRecentPushJobs>> =
      await this.db.rules.listRecentPushJobs({
        ownerUserId,
        ruleId: id,
        limit: limit + 1,
        offset,
      });
    return monitorPage('jobs', rows, query);
  }

  async create(ownerUserId: string, input: MonitorCreateBody) {
    const parsed: ReturnType<typeof parseRuleDraft> = parseRuleDraft({ ...input });
    if (!parsed.ok) throw new MonitorRequestError('INVALID_MONITOR_RULE', parsed.error);
    this.validate({ ...input, ...parsed.value });
    const created: { id: number } = await this.write(() =>
      this.db.rules.createRule({
        ...parsed.value,
        platform: input.platform,
        destinations: input.destinations,
        ownerUserId,
        createdBy: 'api',
      }),
    );
    return this.get(created.id, ownerUserId);
  }

  async update(id: number, ownerUserId: string, input: MonitorPatchBody) {
    const current: RuleWithDestinations = await this.get(id, ownerUserId);
    const parsed: ReturnType<typeof parseRulePatch> = parseRulePatch({ ...input });
    if (!parsed.ok) throw new MonitorRequestError('INVALID_MONITOR_RULE', parsed.error);
    this.validate({ ...input, ...parsed.value }, current);
    const updated: boolean = await this.write(() =>
      this.db.rules.updateRule(id, { ...parsed.value, destinations: input.destinations }, ownerUserId),
    );
    if (!updated) throw ruleNotFound();
    return this.get(id, ownerUserId);
  }

  async delete(id: number, ownerUserId: string) {
    await this.get(id, ownerUserId);
    if (!(await this.db.rules.deleteRule(id, ownerUserId))) throw ruleNotFound();
    return { ok: true };
  }

  private validate(input: MonitorCreateBody | MonitorPatchBody, current?: RuleWithDestinations): void {
    const keywords: string[] = input.keywords ?? current?.keywords ?? [];
    const matchType: string = input.matchType ?? current?.matchType ?? 'contains';
    const error: string | undefined =
      ruleConditionError(
        keywords,
        input.sourceSenderUids ?? current?.sourceSenderUids ?? [],
        current?.sourceSenderNames ?? [],
      ) ?? ruleKeywordsError(keywords, matchType);
    if (error) throw new MonitorRequestError('INVALID_MONITOR_RULE', error);
    if (matchType === 'regex')
      for (const keyword of keywords) {
        try {
          new RegExp(keyword, 'i');
        } catch {
          throw new MonitorRequestError(
            'INVALID_MONITOR_REGEX',
            'A keyword is not a valid regular expression',
          );
        }
      }
    if (input.destinations) {
      if (new Set(input.destinations.map((item) => item.targetId)).size !== input.destinations.length) {
        throw new MonitorRequestError('DUPLICATE_MONITOR_TARGET', 'A target can appear only once in a rule');
      }
      for (const destination of input.destinations) {
        const policy: Record<string, unknown> | undefined = destination.pushStrategy;
        if (policy && Boolean(policy.silentFrom) !== Boolean(policy.silentTo)) {
          throw new MonitorRequestError(
            'INVALID_MONITOR_POLICY',
            'silentFrom and silentTo must be supplied together',
          );
        }
      }
    }
  }

  private async write<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error: unknown) {
      if (error instanceof RuleTargetScopeError)
        throw new MonitorRequestError(
          'MONITOR_TARGET_SCOPE',
          'Target must belong to this owner and notification platform',
        );
      if (error instanceof RuleSourceAccountScopeError)
        throw new MonitorRequestError('MONITOR_ACCOUNT_SCOPE', 'Source accounts must belong to this owner');
      throw error;
    }
  }
}

function ruleNotFound() {
  return new MonitorRequestError('RULE_NOT_FOUND', 'Monitor rule not found', 404);
}

function listOptions(
  ownerUserId: string,
  { limit = 20, offset = 0, platform, q, enabled }: MonitorListQuery,
) {
  return {
    ownerUserId,
    platform,
    q,
    enabled: enabled === undefined ? undefined : enabled === '1',
    limit: limit + 1,
    offset,
  };
}

/** Repositories fetch one lookahead row; the wire response never includes it. */
function monitorPage<K extends string, T>(key: K, rows: T[], { limit = 20, offset = 0 }: MonitorPageQuery) {
  const truncated: boolean = rows.length > limit;
  const items = { [key]: rows.slice(0, limit) } as Record<K, T[]>;
  return {
    ...items,
    pagination: { truncated, nextOffset: truncated && offset + limit <= 10000 ? offset + limit : null },
  };
}
