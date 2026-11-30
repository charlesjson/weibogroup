import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  isRuleMatchType,
  normalizeRuleDestinations,
  normalizeRuleDraft,
  parseRuleDraft,
  parseRulePatch,
  ruleConditionError,
  ruleIngestSourcesError,
  ruleKeywordsError,
  splitList,
} from './rule-intake.js';

describe('rule intake — primitives', () => {
  test('splitList accepts arrays and comma/newline strings, trims, drops empties', () => {
    assert.deepEqual(splitList([' a ', '', 'b']), ['a', 'b']);
    assert.deepEqual(splitList('a, b\nc,,'), ['a', 'b', 'c']);
    assert.deepEqual(splitList(undefined), []);
    assert.deepEqual(splitList(42), []);
  });

  test('isRuleMatchType accepts only the three match types', () => {
    assert.equal(isRuleMatchType('contains'), true);
    assert.equal(isRuleMatchType('exact'), true);
    assert.equal(isRuleMatchType('regex'), true);
    assert.equal(isRuleMatchType('fuzzy'), false);
    assert.equal(isRuleMatchType(undefined), false);
  });

  test('normalizes typed destination routes at one domain intake seam', () => {
    assert.deepEqual(normalizeRuleDestinations(undefined), undefined);
    assert.deepEqual(
      normalizeRuleDestinations([
        {
          targetId: 7,
          template: 'route template',
          pushStrategy: { throttleSec: 30 },
          enabled: false,
        },
      ]),
      [
        {
          targetId: 7,
          template: 'route template',
          pushStrategy: { throttleSec: 30 },
          enabled: false,
        },
      ],
    );
  });

  test('ruleKeywordsError caps regex keyword length only for regex rules', () => {
    const long: string = 'x'.repeat(201);
    assert.match(ruleKeywordsError([long], 'regex') ?? '', /200/);
    assert.equal(ruleKeywordsError([long], 'contains'), undefined);
    assert.equal(ruleKeywordsError(['x'.repeat(200)], 'regex'), undefined);
    assert.equal(ruleKeywordsError(undefined, 'regex'), undefined);
  });

  test('ruleConditionError requires keywords or a sender filter', () => {
    assert.ok(ruleConditionError([], [], []));
    assert.equal(ruleConditionError(['k'], [], []), undefined);
    assert.equal(ruleConditionError([], ['uid'], []), undefined);
    assert.equal(ruleConditionError([], [], ['name']), undefined);
  });

  test('ruleIngestSourcesError: undefined passes, empty and unknown fail', () => {
    assert.equal(ruleIngestSourcesError(undefined), undefined);
    assert.equal(ruleIngestSourcesError(['realtime']), undefined);
    assert.ok(ruleIngestSourcesError([]));
    assert.ok(ruleIngestSourcesError(['bogus-source']));
  });
});

describe('rule intake — parseRuleDraft', () => {
  test('normalizes a full input', () => {
    const parsed: ReturnType<typeof parseRuleDraft> = parseRuleDraft({
      name: ' My rule ',
      keywords: 'apple, banana',
      matchType: 'exact',
      sourceAccounts: ['acc-1'],
      ingestSources: ['catchup'],
      template: 't',
      pushStrategy: { throttleSec: 60 },
    });
    assert.ok(parsed.ok);
    assert.equal(parsed.value.name, 'My rule');
    assert.deepEqual(parsed.value.keywords, ['apple', 'banana']);
    assert.equal(parsed.value.matchType, 'exact');
    assert.deepEqual(parsed.value.ingestSources, ['catchup']);
    assert.deepEqual(parsed.value.pushStrategy, { throttleSec: 60 });
    assert.equal(parsed.value.enabled, true);
  });

  test('defaults: contains match, default ingest sources, enabled', () => {
    const parsed: ReturnType<typeof parseRuleDraft> = parseRuleDraft({ keywords: ['k'] });
    assert.ok(parsed.ok);
    assert.equal(parsed.value.matchType, 'contains');
    assert.deepEqual(parsed.value.ingestSources, ['realtime', 'latest-poll']);
    assert.equal(parsed.value.enabled, true);
  });

  test('sender-only rules are valid without keywords', () => {
    const parsed: ReturnType<typeof parseRuleDraft> = parseRuleDraft({ sourceSenderUids: ['42'] });
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value.keywords, []);
  });

  test('requireKeywords mode rejects keyword-less rows', () => {
    const parsed: ReturnType<typeof parseRuleDraft> = parseRuleDraft(
      { sourceSenderUids: ['42'] },
      { requireKeywords: true },
    );
    assert.ok(!parsed.ok);
    assert.match(parsed.error, /关键词/);
  });

  test('rejects no-condition, bad matchType, long regex, empty ingest sources', () => {
    assert.ok(!parseRuleDraft({}).ok);
    assert.ok(!parseRuleDraft({ keywords: ['k'], matchType: 'fuzzy' }).ok);
    assert.ok(!parseRuleDraft({ keywords: ['x'.repeat(201)], matchType: 'regex' }).ok);
    assert.ok(!parseRuleDraft({ keywords: ['k'], ingestSources: [] }).ok);
  });
});

describe('rule intake — parseRulePatch', () => {
  test('only touches fields present in the input', () => {
    const parsed: ReturnType<typeof parseRulePatch> = parseRulePatch({ enabled: false });
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value, { enabled: false });
  });

  test('normalizes list fields and validates matchType', () => {
    const parsed: ReturnType<typeof parseRulePatch> = parseRulePatch({
      keywords: 'a, b',
      sourceGroups: ['g1'],
    });
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value.keywords, ['a', 'b']);
    assert.deepEqual(parsed.value.sourceGroups, ['g1']);
    assert.ok(!parseRulePatch({ matchType: 'nope' }).ok);
  });

  test('rejects emptying ingest sources', () => {
    const parsed: ReturnType<typeof parseRulePatch> = parseRulePatch({ ingestSources: [] });
    assert.ok(!parsed.ok);
    assert.match(parsed.error, /消息来源/);
  });

  test('applies the regex cap when the patch itself carries both fields', () => {
    const parsed: ReturnType<typeof parseRulePatch> = parseRulePatch({
      keywords: ['x'.repeat(201)],
      matchType: 'regex',
    });
    assert.ok(!parsed.ok);
  });
});

describe('rule intake — normalizeRuleDraft', () => {
  test('is lenient: invalid matchType coerces, nothing throws', () => {
    const draft: ReturnType<typeof normalizeRuleDraft> = normalizeRuleDraft({
      matchType: 'bogus',
      keywords: 42,
      enabled: '0',
    });
    assert.equal(draft.matchType, 'contains');
    assert.deepEqual(draft.keywords, []);
    assert.equal(draft.enabled, false);
  });
});
