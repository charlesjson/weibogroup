import { normalizeIngestSources, type IngestSource } from './ingest-sources.js';

/**
 * Single intake surface for keyword-rule input. Admin routes, bot commands and
 * import all parse/validate through here; `db/repo/rules.ts` re-uses the same
 * field checks as its final DB invariants. Field validation must not be
 * re-implemented at any individual surface.
 */

export const RULE_MATCH_TYPES = ['contains', 'exact', 'regex'] as const;
export type RuleMatchType = (typeof RULE_MATCH_TYPES)[number];

export const REGEX_KEYWORD_MAX_LENGTH = 200 satisfies number;

export type RuleKeywordsErrorCode = 'regexTooLong';

export function isRuleMatchType(value: unknown): value is RuleMatchType {
  return typeof value === 'string' && (RULE_MATCH_TYPES as readonly string[]).includes(value);
}

/** The one list splitter: arrays pass through, strings split on comma/newline; all trimmed, empties dropped. */
export function splitList(value: unknown): string[] {
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    return items.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof value === 'string')
    return value
      .split(/[\n,]/)
      .map((item) => item.trim())
      .filter(Boolean);
  return [];
}

/** Return a stable, locale-independent validation code for regex keyword errors. */
export function ruleKeywordsErrorCode(
  keywords: string[] | undefined,
  matchType: string | undefined,
): RuleKeywordsErrorCode | undefined {
  if (matchType !== 'regex') return undefined;
  for (const keyword of keywords ?? []) {
    if (keyword.length > REGEX_KEYWORD_MAX_LENGTH) return 'regexTooLong';
  }
  return undefined;
}

/** Backwards-compatible Chinese API/repository error text. UI surfaces should use the code above. */
export function ruleKeywordsError(
  keywords: string[] | undefined,
  matchType: string | undefined,
): string | undefined {
  const code: 'regexTooLong' | undefined = ruleKeywordsErrorCode(keywords, matchType);
  return code === 'regexTooLong' ? '正则规则不能超过 ' + REGEX_KEYWORD_MAX_LENGTH + ' 个字符' : undefined;
}

/**
 * A rule with neither keywords nor sender filters can never fire
 * (buildRuleMatch requires one of the two) — reject at intake.
 */
export function ruleConditionError(
  keywords: string[],
  senderUids: string[],
  senderNames: string[],
): string | undefined {
  if (keywords.length === 0 && senderUids.length === 0 && senderNames.length === 0) {
    return '关键词与发送者过滤不能同时为空';
  }
  return undefined;
}

export function ruleIngestSourcesError(sources: readonly string[] | undefined): string | undefined {
  if (sources === undefined) return undefined;
  if (sources.length === 0) return '至少需要选择一个消息来源';
  const normalized: ReturnType<typeof normalizeIngestSources> = normalizeIngestSources([...sources], []);
  if (normalized.length !== new Set(sources).size) return '包含不支持的消息来源';
  return undefined;
}

export interface RuleDraft {
  name: string;
  keywords: string[];
  matchType: RuleMatchType;
  sourceAccounts: string[];
  sourceGroups: string[];
  sourceSenderUids: string[];
  sourceSenderNames: string[];
  ingestSources: IngestSource[];
  template: string;
  pushStrategy: Record<string, unknown>;
  enabled: boolean;
}

export interface RuleDestinationDraft {
  targetId: number;
  template?: string;
  pushStrategy?: Record<string, unknown>;
  enabled?: boolean;
}

/** Normalize the optional multi-route wire field at the notification-domain seam. */
export function normalizeRuleDestinations(value: unknown): RuleDestinationDraft[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    const destination: Record<string, unknown> =
      typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : {};
    return {
      targetId: Number(destination.targetId),
      template: destination.template === undefined ? undefined : String(destination.template),
      pushStrategy:
        typeof destination.pushStrategy === 'object' && destination.pushStrategy
          ? (destination.pushStrategy as Record<string, unknown>)
          : undefined,
      enabled: destination.enabled === undefined ? undefined : Boolean(destination.enabled),
    };
  });
}

export type RuleIntakeResult<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** Lenient coercion of a raw create-shaped input into a displayable draft — no validation. */
export function normalizeRuleDraft(raw: Record<string, unknown>): RuleDraft {
  return {
    name: String(raw.name ?? '').trim(),
    keywords: splitList(raw.keywords),
    matchType: isRuleMatchType(raw.matchType) ? raw.matchType : 'contains',
    sourceAccounts: splitList(raw.sourceAccounts),
    sourceGroups: splitList(raw.sourceGroups),
    sourceSenderUids: splitList(raw.sourceSenderUids),
    sourceSenderNames: splitList(raw.sourceSenderNames),
    ingestSources: normalizeIngestSources(raw.ingestSources),
    template: String(raw.template ?? ''),
    pushStrategy:
      typeof raw.pushStrategy === 'object' && raw.pushStrategy
        ? (raw.pushStrategy as Record<string, unknown>)
        : {},
    enabled: raw.enabled !== false && raw.enabled !== 0 && raw.enabled !== '0',
  };
}

/**
 * Parse a create-shaped rule input (admin create, import row, bot /addrule).
 * `requireKeywords` is the import surface's stricter policy — an import row
 * without keywords is almost always a mistaken file, while interactively
 * created sender-only rules are legitimate.
 */
export function parseRuleDraft(
  raw: Record<string, unknown>,
  opts: { requireKeywords?: boolean } = {},
): RuleIntakeResult<RuleDraft> {
  const draft: RuleDraft = normalizeRuleDraft(raw);
  if (opts.requireKeywords && draft.keywords.length === 0) return fail('至少需要一个关键词');
  if (
    raw.matchType !== undefined &&
    raw.matchType !== null &&
    raw.matchType !== '' &&
    !isRuleMatchType(raw.matchType)
  ) {
    return fail('matchType 只能是 contains / exact / regex');
  }
  const error: string | undefined =
    ruleKeywordsError(draft.keywords, draft.matchType) ??
    ruleConditionError(draft.keywords, draft.sourceSenderUids, draft.sourceSenderNames) ??
    ruleIngestSourcesError(draft.ingestSources);
  if (error) return fail(error);
  return { ok: true, value: draft };
}

/**
 * Parse a patch-shaped rule input (admin PATCH, bot /setrule): only fields
 * present in `raw` appear in the result. Cross-field checks against the
 * stored rule (merged no-condition state, regex cap against an existing
 * matchType) remain in the repo, which sees the merged row.
 */
export function parseRulePatch(raw: Record<string, unknown>): RuleIntakeResult<Partial<RuleDraft>> {
  const patch: Partial<RuleDraft> = {};
  if (raw.name !== undefined) patch.name = String(raw.name).trim();
  if (raw.keywords !== undefined) patch.keywords = splitList(raw.keywords);
  if (raw.matchType !== undefined) {
    if (!isRuleMatchType(raw.matchType)) return fail('matchType 只能是 contains / exact / regex');
    patch.matchType = raw.matchType;
  }
  if (raw.sourceAccounts !== undefined) patch.sourceAccounts = splitList(raw.sourceAccounts);
  if (raw.sourceGroups !== undefined) patch.sourceGroups = splitList(raw.sourceGroups);
  if (raw.sourceSenderUids !== undefined) patch.sourceSenderUids = splitList(raw.sourceSenderUids);
  if (raw.sourceSenderNames !== undefined) patch.sourceSenderNames = splitList(raw.sourceSenderNames);
  if (raw.ingestSources !== undefined) {
    const sources: ReturnType<typeof normalizeIngestSources> = normalizeIngestSources(raw.ingestSources, []);
    const error: string | undefined = ruleIngestSourcesError(sources);
    if (error) return fail(error);
    patch.ingestSources = sources;
  }
  if (raw.template !== undefined) patch.template = String(raw.template);
  if (typeof raw.pushStrategy === 'object' && raw.pushStrategy)
    patch.pushStrategy = raw.pushStrategy as Record<string, unknown>;
  if (raw.enabled !== undefined) patch.enabled = Boolean(raw.enabled);
  const error: string | undefined = ruleKeywordsError(patch.keywords, patch.matchType);
  if (error) return fail(error);
  return { ok: true, value: patch };
}
