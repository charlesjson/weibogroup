import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildRuleMatch, matchRuleKeywords } from './rules.js';

const baseRule = {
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

  test('applies account, group and sender filters', () => {
    const event = { id: 9, accountId: 'acc', groupId: 'g1', messageId: 'm1', source: 'src' };
    const payload = { content: '苹果', senderUid: 'u1', senderName: 'Alice', groupName: 'Group' };
    assert.ok(buildRuleMatch({ ...baseRule, sourceAccounts: ['acc'], sourceGroups: ['g1'] }, event, payload));
    assert.equal(buildRuleMatch({ ...baseRule, sourceAccounts: ['other'] }, event, payload), undefined);
    assert.ok(buildRuleMatch({ ...baseRule, keywords: [], sourceSenderNames: ['alice'] }, event, payload));
    assert.equal(buildRuleMatch({ ...baseRule, keywords: [], sourceSenderUids: ['u2'] }, event, payload), undefined);
  });
});
