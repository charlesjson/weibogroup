import { INGEST_SOURCES } from './ingest-sources.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  buildRuleMatch,
  evaluatePushStrategy,
  matchRuleKeywords,
  type PushStrategyDecision,
} from './rules.js';
import type { RuleWithDestinations, MatcherRule } from '../db/repo/rules.js';

const baseRule: RuleWithDestinations = {
  id: 1,
  ownerUserId: 'legacy-owner',
  platform: 'telegram',
  destinations: [
    {
      id: 4,
      targetId: 3,
      platform: 'telegram',
      channelConfigId: 2,
      targetChat: '-100',
      targetEnabled: 1,
      enabled: 1,
      template: '',
      pushStrategy: {},
    },
  ],
  name: 'r',
  keywords: ['苹果'],
  matchType: 'contains',
  sourceAccounts: [],
  sourceGroups: [],
  sourceSenderUids: [],
  sourceSenderNames: [],
  ingestSources: ['realtime'],
  enabled: 1,
  createdBy: 'admin',
  createdAt: 1,
  updatedAt: 1,
  hitCount: 0,
};

describe('notify rule engine', () => {
  test('matches contains / exact / regex keywords', () => {
    assert.deepEqual(matchRuleKeywords('今天有苹果', ['苹果', '梨'], 'contains'), ['苹果']);
    assert.deepEqual(matchRuleKeywords('苹果', ['苹果', '梨'], 'exact'), ['苹果']);
    assert.deepEqual(matchRuleKeywords('青苹果', ['苹果'], 'exact'), []);
    assert.deepEqual(matchRuleKeywords('abc-123', ['abc-\\d+'], 'regex'), ['abc-\\d+']);
  });

  test('invalid regex patterns never match and never throw, even when repeated', () => {
    // Bad patterns are negative-cached: the second call hits the cache
    // instead of recompiling (and re-throwing inside) per message.
    assert.deepEqual(matchRuleKeywords('anything', ['[unclosed'], 'regex'), []);
    assert.deepEqual(matchRuleKeywords('a valid message', ['[unclosed', 'valid.*'], 'regex'), ['valid.*']);
  });

  test('push strategy enforces throttle, silent hours and max per hour', () => {
    assert.deepEqual(evaluatePushStrategy({ strategy: { throttleSec: 60 }, nowEpoch: 100, lastSentAt: 80 }), {
      allowed: false,
      reason: 'throttle',
    });
    assert.deepEqual(
      evaluatePushStrategy({ strategy: { maxPerHour: 2 }, nowEpoch: 100, sentInCurrentHour: 2 }),
      { allowed: false, reason: 'max_per_hour' },
    );
    assert.deepEqual(
      evaluatePushStrategy({ strategy: { silentFrom: '00:00', silentTo: '23:59' }, nowEpoch: 100 }),
      { allowed: false, reason: 'silent_hours' },
    );
    assert.deepEqual(evaluatePushStrategy({ strategy: { throttleSec: 60 }, nowEpoch: 200, lastSentAt: 80 }), {
      allowed: true,
    });
  });

  test('silent hours compare wall-clock minutes, including overnight windows', () => {
    const strategy: { silentFrom: string; silentTo: string } = { silentFrom: '23:00', silentTo: '07:00' };
    const at = (hour: number, minute: number): PushStrategyDecision =>
      evaluatePushStrategy({ strategy, nowEpoch: 0, nowMinuteOfDay: hour * 60 + minute });
    assert.deepEqual(at(23, 30), { allowed: false, reason: 'silent_hours' });
    assert.deepEqual(at(3, 0), { allowed: false, reason: 'silent_hours' });
    assert.deepEqual(at(7, 0), { allowed: true });
    assert.deepEqual(at(12, 0), { allowed: true });
  });

  test('silent hours use the configured IANA timezone instead of the process timezone', () => {
    const strategy: { silentFrom: string; silentTo: string } = { silentFrom: '23:00', silentTo: '07:00' };
    const epoch: number = Date.UTC(2026, 6, 15, 15, 30, 0) / 1000;
    assert.deepEqual(evaluatePushStrategy({ strategy, nowEpoch: epoch, timeZone: 'Asia/Shanghai' }), {
      allowed: false,
      reason: 'silent_hours',
    });
    assert.deepEqual(evaluatePushStrategy({ strategy, nowEpoch: epoch, timeZone: 'America/New_York' }), {
      allowed: true,
    });
  });

  test('applies account, group and sender filters', () => {
    const event: { id: number; accountId: string; groupId: string; messageId: string; source: string } = {
      id: 9,
      accountId: 'acc',
      groupId: 'g1',
      messageId: 'm1',
      source: 'realtime',
    };
    const payload: { content: string; senderUid: string; senderName: string; groupName: string } = {
      content: '苹果',
      senderUid: 'u1',
      senderName: 'Alice',
      groupName: 'Group',
    };
    assert.ok(buildRuleMatch({ ...baseRule, sourceAccounts: ['acc'], sourceGroups: ['g1'] }, event, payload));
    assert.equal(buildRuleMatch({ ...baseRule, sourceAccounts: ['other'] }, event, payload), undefined);
    assert.ok(
      buildRuleMatch({ ...baseRule, keywords: [], sourceSenderNames: ['alice'] }, event, {
        ...payload,
        senderUid: undefined,
      }),
    );
    assert.equal(
      buildRuleMatch({ ...baseRule, keywords: [], sourceSenderUids: ['u2'] }, event, payload),
      undefined,
    );
  });

  test('uses sender names only when the message has no canonical UID', () => {
    const event: { id: number; accountId: string; groupId: string; messageId: string; source: string } = {
      id: 9,
      accountId: 'acc',
      groupId: 'g1',
      messageId: 'm1',
      source: 'realtime',
    };
    const rule = {
      ...baseRule,
      keywords: [],
      sourceSenderUids: ['u2'],
      sourceSenderNames: ['Alice'],
    } satisfies MatcherRule;

    assert.equal(
      buildRuleMatch(rule, event, {
        content: 'message',
        senderUid: 'u1',
        senderName: 'Alice',
        groupName: 'Group',
      }),
      undefined,
    );
    assert.ok(
      buildRuleMatch(rule, event, {
        content: 'message',
        senderName: 'Alice',
        groupName: 'Group',
      }),
    );
    assert.ok(
      buildRuleMatch(rule, event, {
        content: 'message',
        senderUid: 'u2',
        senderName: 'Renamed',
        groupName: 'Group',
      }),
    );
  });

  test('filters matches by configured ingest source', () => {
    const payload: { content: string; senderName: string; groupName: string } = {
      content: '苹果',
      senderName: 'Alice',
      groupName: 'Group',
    };
    const catchupEvent: {
      id: number;
      accountId: string;
      groupId: string;
      messageId: string;
      source: string;
    } = { id: 9, accountId: 'acc', groupId: 'g1', messageId: 'm1', source: 'catchup' };
    assert.equal(buildRuleMatch(baseRule, catchupEvent, payload), undefined);
    assert.ok(buildRuleMatch({ ...baseRule, ingestSources: ['realtime', 'catchup'] }, catchupEvent, payload));
  });

  test('only an unrestricted source selection accepts an original with unknown provenance', () => {
    const e = { id: 1, accountId: 'acc', groupId: 'g1', messageId: '20', source: 'unknown' };
    for (const sources of [[], ['realtime'], ['catchup']] as const)
      assert.equal(
        buildRuleMatch({ ...baseRule, ingestSources: [...sources] }, e, { content: '苹果' }),
        undefined,
      );
    assert.ok(
      buildRuleMatch({ ...baseRule, ingestSources: [...INGEST_SOURCES] }, e, {
        content: '苹果',
        senderName: 'Alice',
        groupName: 'Group',
      }),
    );
  });
  test('matching stays independent from the configured delivery destinations', () => {
    const match: ReturnType<typeof buildRuleMatch> = buildRuleMatch(
      { ...baseRule, destinations: [] },
      { id: 9, accountId: 'acc', groupId: 'g1', messageId: 'm1', source: 'realtime' },
      { content: '苹果', senderName: 'Alice', groupName: 'Group' },
    );
    assert.equal(match?.ruleId, baseRule.id);
    assert.deepEqual(match?.matchedKeywords, ['苹果']);
  });
});
