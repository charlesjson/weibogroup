import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildOverview, successRate, summarizeRows } from './stats.js';
import type { ChatStatsRow, KeywordStatsRow, RuleStatsRow } from '../db/repo/rules.js';

describe('notify stats helpers', () => {
  test('successRate handles empty and non-empty push totals', () => {
    assert.equal(successRate({ pushCount: 0, sentCount: 0 }), 1);
    assert.equal(successRate({ pushCount: 4, sentCount: 3 }), 0.75);
  });

  test('summarizeRows groups by platform and channelConfigId', () => {
    const rows: ReturnType<typeof summarizeRows> = summarizeRows([
      {
        platform: 'telegram',
        channelConfigId: 1,
        hitCount: 2,
        pushCount: 3,
        sentCount: 2,
        failedCount: 1,
        deadCount: 0,
      },
      {
        platform: 'telegram',
        channelConfigId: 1,
        hitCount: 1,
        pushCount: 1,
        sentCount: 1,
        failedCount: 0,
        deadCount: 0,
      },
      {
        platform: 'discord',
        channelConfigId: 2,
        hitCount: 5,
        pushCount: 5,
        sentCount: 4,
        failedCount: 1,
        deadCount: 1,
      },
    ]);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], {
      platform: 'discord',
      channelConfigId: 2,
      hitCount: 5,
      pushCount: 5,
      sentCount: 4,
      failedCount: 1,
      deadCount: 1,
      successRate: 0.8,
      chatCount: 0,
      ruleCount: 0,
    });
    assert.equal(rows[1].pushCount, 4);
    assert.equal(rows[1].successRate, 0.75);
  });

  test('buildOverview reports totals and channel counts', () => {
    const overview: ReturnType<typeof buildOverview> = buildOverview({
      chats: [
        {
          targetId: 1,
          platform: 'telegram',
          channelConfigId: 1,
          chatId: 'c1',
          chatType: 'group',
          displayName: 'one',
          targetEnabled: 1,
          ruleCount: 2,
          hitCount: 3,
          pushCount: 4,
          sentCount: 3,
          failedCount: 1,
          deadCount: 0,
        },
      ],
      rules: [
        {
          ruleId: 1,
          targetId: 1,
          platform: 'telegram',
          channelConfigId: 1,
          chatId: 'c1',
          ruleName: 'r1',
          matchType: 'contains',
          enabled: 1,
          keywords: ['a'],
          hitCount: 3,
          pushCount: 4,
          sentCount: 3,
          failedCount: 1,
          deadCount: 0,
        },
      ],
      keywords: [
        {
          keyword: 'a',
          platform: 'telegram',
          channelConfigId: 1,
          ruleCount: 1,
          hitCount: 3,
          pushCount: 4,
          sentCount: 3,
          failedCount: 1,
          deadCount: 0,
        },
      ],
    });
    assert.equal(overview.channels.length, 1);
    assert.equal(overview.totals.channelCount, 1);
    assert.equal(overview.totals.ruleCount, 1);
    assert.equal(overview.totals.keywordCount, 1);
    assert.equal(overview.totals.successRate, 0.75);
  });

  test('buildOverview counts shared rule hits and rules once globally', () => {
    const chat = (
      targetId: number,
      channelConfigId: number,
      hitCount: number,
      pushCount: number,
    ): ChatStatsRow => ({
      targetId,
      platform: 'telegram',
      channelConfigId,
      chatId: `c${targetId}`,
      chatType: 'group',
      displayName: `chat-${targetId}`,
      targetEnabled: 1,
      ruleCount: 1,
      hitCount,
      pushCount,
      sentCount: pushCount,
      failedCount: 0,
      deadCount: 0,
    });
    const rule = (targetId: number, channelConfigId: number): RuleStatsRow => ({
      ruleId: 7,
      targetId,
      platform: 'telegram',
      channelConfigId,
      chatId: `c${targetId}`,
      ruleName: 'shared',
      matchType: 'contains',
      enabled: 1,
      keywords: ['shared-keyword'],
      hitCount: 5,
      pushCount: 1,
      sentCount: 1,
      failedCount: 0,
      deadCount: 0,
    });
    const keyword = (channelConfigId: number): KeywordStatsRow => ({
      keyword: 'shared-keyword',
      platform: 'telegram',
      channelConfigId,
      ruleCount: 1,
      hitCount: 5,
      pushCount: 1,
      sentCount: 1,
      failedCount: 0,
      deadCount: 0,
    });

    const overview: ReturnType<typeof buildOverview> = buildOverview({
      chats: [chat(1, 10, 5, 1), chat(2, 10, 5, 1), chat(3, 11, 5, 1)],
      rules: [rule(1, 10), rule(2, 10), rule(3, 11)],
      keywords: [keyword(10), keyword(11)],
    });

    assert.equal(overview.channels.find((channel) => channel.channelConfigId === 10)?.hitCount, 5);
    assert.equal(overview.channels.find((channel) => channel.channelConfigId === 10)?.ruleCount, 1);
    assert.equal(overview.totals.hitCount, 5);
    assert.equal(overview.totals.pushCount, 3);
    assert.equal(overview.totals.ruleCount, 1);
    assert.equal(overview.totals.keywordCount, 1);
  });
});
