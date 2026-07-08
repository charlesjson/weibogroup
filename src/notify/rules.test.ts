import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildRuleMatch, evaluatePushStrategy, matchRuleKeywords } from './rules.js';
import type { RuleWithTarget } from '../db/repo/rules.js';

const baseRule: RuleWithTarget = {
  id: 1,
  platform: 'telegram',
  channelConfigId: 2,
  targetId: 3,
  targetChat: '-100',
  targetEnabled: 1,
  name: 'r',
  keywords: ['苹果'],
  matchType: 'contains',
  sourceAccounts: [],
  sourceGroups: [],
  sourceSenderUids: [],
  sourceSenderNames: [],
  ingestSources: ['realtime'],
  template: '',
  pushStrategy: {},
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

  test('push strategy enforces throttle, silent hours and max per hour', () => {
    assert.deepEqual(evaluatePushStrategy({ strategy: { throttleSec: 60 }, nowEpoch: 100, lastSentAt: 80 }), { allowed: false, reason: 'throttle' });
    assert.deepEqual(evaluatePushStrategy({ strategy: { maxPerHour: 2 }, nowEpoch: 100, sentInCurrentHour: 2 }), { allowed: false, reason: 'max_per_hour' });
    assert.deepEqual(evaluatePushStrategy({ strategy: { silentFrom: '00:00', silentTo: '23:59' }, nowEpoch: 100 }), { allowed: false, reason: 'silent_hours' });
    assert.deepEqual(evaluatePushStrategy({ strategy: { throttleSec: 60 }, nowEpoch: 200, lastSentAt: 80 }), { allowed: true });
  });

  test('applies account, group and sender filters', () => {
    const event = { id: 9, accountId: 'acc', groupId: 'g1', messageId: 'm1', source: 'realtime' };
    const payload = { content: '苹果', senderUid: 'u1', senderName: 'Alice', groupName: 'Group' };
    assert.ok(buildRuleMatch({ ...baseRule, sourceAccounts: ['acc'], sourceGroups: ['g1'] }, event, payload));
    assert.equal(buildRuleMatch({ ...baseRule, sourceAccounts: ['other'] }, event, payload), undefined);
    assert.ok(buildRuleMatch({ ...baseRule, keywords: [], sourceSenderNames: ['alice'] }, event, payload));
    assert.equal(buildRuleMatch({ ...baseRule, keywords: [], sourceSenderUids: ['u2'] }, event, payload), undefined);
  });

  test('filters matches by configured ingest source', () => {
    const payload = { content: '苹果', senderName: 'Alice', groupName: 'Group' };
    const catchupEvent = { id: 9, accountId: 'acc', groupId: 'g1', messageId: 'm1', source: 'catchup' };
    assert.equal(buildRuleMatch(baseRule, catchupEvent, payload), undefined);
    assert.ok(buildRuleMatch({ ...baseRule, ingestSources: ['realtime', 'catchup'] }, catchupEvent, payload));
  });

  test('builds platform-tagged matches for discord rules', () => {
    const match = buildRuleMatch(
      { ...baseRule, platform: 'discord', channelConfigId: 77, targetChat: '123456789012345678' },
      { id: 9, accountId: 'acc', groupId: 'g1', messageId: 'm1', source: 'realtime' },
      { content: '苹果', senderName: 'Alice', groupName: 'Group' },
    );
    assert.equal(match?.platform, 'discord');
    assert.equal(match?.channelConfigId, 77);
    assert.equal(match?.targetChat, '123456789012345678');
  });
});
