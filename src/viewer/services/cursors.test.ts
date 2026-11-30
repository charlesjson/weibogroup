import assert from 'node:assert/strict';
import test from 'node:test';
import type { MessagePageCursor } from '../../db/types.js';
import {
  decodeAccountCursor,
  decodeGroupCursor,
  decodeMessageCursor,
  encodeAccountCursor,
  encodeGroupCursor,
  encodeMessageCursor,
  groupCursorFilterKey,
  type MessageCursorScope,
} from './cursors.js';

const message: MessagePageCursor = {
  messageTime: 1_700_000_000,
  messageId: 'm-1',
  accountId: 'a-1',
  groupId: 'g-1',
};

function required(token: string | null): string {
  assert.ok(token);
  return token;
}

function scope(sort: 'time' | 'relevance' = 'time'): MessageCursorScope {
  return {
    accountId: 'a-1',
    groupId: 'g-1',
    senderUid: 'u-1',
    search: 'needle',
    order: 'desc' as const,
    sort,
    searchMode: sort === 'relevance' ? ('lexical' as const) : undefined,
    currentFrom: '2026-08-01',
    currentTo: '2026-08-12',
    legacyFrom: 1_754_006_400,
    legacyTo: 1_754_956_800,
  };
}

test('message cursor round-trips time and relevance positions', () => {
  const messageScope: MessageCursorScope = scope();
  const token: string = required(encodeMessageCursor(message, messageScope));
  assert.deepEqual(decodeMessageCursor(token, messageScope), message);

  const relevance: MessagePageCursor = {
    ...message,
    relevance: 0.875,
    searchMode: 'hybrid',
    embeddingModel: 'model-v1',
  };
  const relevanceScope: MessageCursorScope = scope('relevance');
  const relevanceToken: string = required(encodeMessageCursor(relevance, relevanceScope));
  assert.deepEqual(decodeMessageCursor(relevanceToken, relevanceScope), relevance);
});

test('message cursor rejects malformed tokens and invalid JSON', () => {
  const messageScope: MessageCursorScope = scope();
  for (const token of ['not-a-cursor', Buffer.from('{"x":', 'utf8').toString('base64url')]) {
    assert.throws(() => decodeMessageCursor(token, messageScope));
  }
  assert.equal(decodeMessageCursor(undefined, messageScope), undefined);
});

test('resource cursors bind both resource and filter', () => {
  const accountToken: string = required(encodeAccountCursor({ displayOrder: 3, accountId: 'a-1' }));
  assert.deepEqual(decodeAccountCursor(accountToken), { displayOrder: 3, accountId: 'a-1' });
  assert.throws(() => decodeGroupCursor(accountToken, 'a-1'));

  const accountEnvelope = JSON.parse(Buffer.from(accountToken, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >;
  const mismatchedFilter: string = Buffer.from(
    JSON.stringify({
      ...accountEnvelope,
      filterKey: 'different',
    }),
    'utf8',
  ).toString('base64url');
  assert.throws(() => decodeAccountCursor(mismatchedFilter));
  const mismatchedResource: string = Buffer.from(
    JSON.stringify({
      ...accountEnvelope,
      resource: 'groups',
    }),
    'utf8',
  ).toString('base64url');
  assert.throws(() => decodeAccountCursor(mismatchedResource));

  const groupToken: string = required(
    encodeGroupCursor(
      {
        accountId: 'a-1',
        groupId: 'g-1',
        name: 'Group',
        displayOrder: null,
      },
      'a-1',
    ),
  );
  assert.deepEqual(decodeGroupCursor(groupToken, 'a-1'), {
    accountId: 'a-1',
    groupId: 'g-1',
    name: 'Group',
    displayOrder: null,
  });
  assert.throws(() => decodeGroupCursor(groupToken, 'a-2'));
  assert.equal(groupCursorFilterKey(), '[null]');
});

test('resource cursors enforce PostgreSQL integer bounds', () => {
  const accountToken: string = required(
    encodeAccountCursor({ displayOrder: 2_147_483_648, accountId: 'a-1' }),
  );
  assert.throws(() => decodeAccountCursor(accountToken));
  const groupToken: string = required(
    encodeGroupCursor({
      displayOrder: -2_147_483_649,
      accountId: 'a-1',
      groupId: 'g-1',
      name: 'Group',
    }),
  );
  assert.throws(() => decodeGroupCursor(groupToken));
});

test('message cursor enforces PostgreSQL integer timestamp bounds', () => {
  const messageScope: MessageCursorScope = scope();
  const envelope = JSON.parse(
    Buffer.from(required(encodeMessageCursor(message, messageScope)), 'base64url').toString('utf8'),
  ) as Record<string, unknown>;
  for (const messageTime of [1.5, -2_147_483_649, 2_147_483_648]) {
    const forged: string = Buffer.from(
      JSON.stringify({
        ...envelope,
        position: { ...message, messageTime },
      }),
      'utf8',
    ).toString('base64url');
    assert.throws(() => decodeMessageCursor(forged, messageScope), String(messageTime));
  }
});

test('message cursor validates relevance and search mode shape', () => {
  const relevanceScope: MessageCursorScope = scope('relevance');
  const base = JSON.parse(
    Buffer.from(required(encodeMessageCursor(message, relevanceScope)), 'base64url').toString('utf8'),
  ) as Record<string, unknown>;
  const forge = (position: Record<string, unknown>): string =>
    Buffer.from(JSON.stringify({ ...base, position }), 'utf8').toString('base64url');
  assert.throws(() => decodeMessageCursor(forge({ ...message }), relevanceScope));
  assert.throws(() =>
    decodeMessageCursor(forge({ ...message, relevance: 1, searchMode: 'semantic' }), relevanceScope),
  );
  assert.throws(() =>
    decodeMessageCursor(
      forge({ ...message, relevance: 1, searchMode: 'semantic', embeddingModel: '' }),
      relevanceScope,
    ),
  );
  assert.throws(() =>
    decodeMessageCursor(forge({ ...message, relevance: 1, searchMode: 'bogus' }), relevanceScope),
  );
});

test('message cursor accepts legacy v1 epoch filter keys', () => {
  const messageScope: MessageCursorScope = scope();
  const current = JSON.parse(
    Buffer.from(required(encodeMessageCursor(message, messageScope)), 'base64url').toString('utf8'),
  ) as Record<string, unknown>;
  const legacy: string = Buffer.from(
    JSON.stringify({
      ...current,
      version: 1,
      filterKey: JSON.stringify([
        messageScope.accountId,
        messageScope.groupId,
        messageScope.senderUid ?? null,
        messageScope.search ?? null,
        messageScope.legacyFrom,
        messageScope.legacyTo,
        messageScope.order ?? 'desc',
      ]),
    }),
    'utf8',
  ).toString('base64url');
  assert.deepEqual(decodeMessageCursor(legacy, messageScope), message);
  assert.throws(() => decodeMessageCursor(legacy, { ...messageScope, legacyFrom: 'wrong' }));
});
