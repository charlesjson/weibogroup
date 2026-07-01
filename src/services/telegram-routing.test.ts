import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRouteMatch,
  matchKeywords,
  parseDelimitedList,
  type TelegramAlertEventInput,
  type TelegramAlertPayloadInput,
  type TelegramRouteMatchInput,
} from './telegram-routing.js';

const baseRoute: TelegramRouteMatchInput = {
  id: 1,
  botId: 2,
  label: 'route',
  targetChats: '-1001,@mychannel',
  keywords: '',
  messageTemplate: '',
  filterAccounts: '',
  filterGroups: '',
  filterSenderUids: '',
  filterSenderNames: '',
};

const baseEvent: TelegramAlertEventInput = {
  accountId: 'acc1',
  groupId: 'g1',
  messageId: 'm1',
  source: 'weibo-collector',
};

const basePayload: TelegramAlertPayloadInput = {
  content: 'Alice mentioned apple today',
  senderUid: 'u1',
  senderName: 'Alice',
  messageTime: 100,
  groupName: 'Group A',
};

describe('telegram-routing helpers', () => {
  test('parseDelimitedList trims and removes empty items', () => {
    assert.deepEqual(parseDelimitedList(' a,\n b ,, \n'), ['a', 'b']);
  });

  test('matchKeywords is case-insensitive', () => {
    assert.deepEqual(matchKeywords('Hello Apple', ['apple', 'pear']), ['apple']);
  });

  test('keyword route triggers on matched global keyword', () => {
    const match = buildRouteMatch(baseRoute, baseEvent, basePayload, ['apple']);
    assert.ok(match);
    assert.equal(match.source, 'keyword');
    assert.deepEqual(match.targets, ['-1001', '@mychannel']);
    assert.deepEqual(match.keywords, ['apple']);
  });

  test('sender-only route triggers without keywords', () => {
    const match = buildRouteMatch({
      ...baseRoute,
      keywords: '',
      filterSenderUids: 'u1',
      targetChats: '@sender_watch',
    }, baseEvent, basePayload, []);
    assert.ok(match);
    assert.equal(match.source, 'sender');
    assert.deepEqual(match.keywords, []);
    assert.deepEqual(match.targets, ['@sender_watch']);
  });

  test('sender-only route ignores non-matching sender', () => {
    const match = buildRouteMatch({
      ...baseRoute,
      filterSenderNames: 'Bob',
    }, baseEvent, basePayload, []);
    assert.equal(match, undefined);
  });

  test('sender + keyword route requires both the sender filter and a keyword hit', () => {
    const route = {
      ...baseRoute,
      keywords: 'apple',
      filterSenderNames: 'Alice',
      targetChats: '@combo',
    };
    assert.ok(buildRouteMatch(route, baseEvent, basePayload, []));
    assert.equal(
      buildRouteMatch(route, baseEvent, { ...basePayload, senderName: 'Bob' }, []),
      undefined,
    );
    assert.equal(
      buildRouteMatch(route, baseEvent, { ...basePayload, content: 'no keyword here' }, []),
      undefined,
    );
  });

  test('account and group filters are enforced before routing', () => {
    const route = {
      ...baseRoute,
      filterAccounts: 'other',
      filterGroups: 'Other Group',
    };
    assert.equal(buildRouteMatch(route, baseEvent, basePayload, ['apple']), undefined);
  });
});
