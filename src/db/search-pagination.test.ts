import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';
import { createTestDatabase } from './testing.js';
import type { ChatDatabase } from './index.js';
import type { MessagePageCursor } from './types.js';

async function fixture(): Promise<ChatDatabase> {
  const db: ChatDatabase = await createTestDatabase();
  await db.accounts.upsertAccount({
    ownerUserId: BOOTSTRAP_OWNER_ID,
    accountId: 'search-pages',
    profileDir: '/tmp/search-pages',
  });
  await db.groups.upsertGroup('search-pages', 'group', 'Search pages');
  await db.messages.upsertUser({ accountId: 'search-pages', uid: 'u1', screenName: 'needle', rawJson: {} });
  await db.messages.upsertUser({ accountId: 'search-pages', uid: 'u2', screenName: 'Other', rawJson: {} });
  for (let id: number = 1; id <= 40; id++) {
    await db.messages.upsertMessage({
      accountId: 'search-pages',
      groupId: 'group',
      messageId: String(id),
      messageTime: id,
      senderUid: id % 2 === 0 ? 'u1' : 'u2',
      senderName: id === 1 ? 'alpha' : 'Old name',
      content: id <= 10 ? 'needle alpha beta' : id <= 25 ? 'alpha' : 'beta',
      rawJson: {},
    });
  }
  return db;
}

test('single-term pages keep direct/profile overlap, both cursor directions and date bounds', async () => {
  const db: ChatDatabase = await fixture();
  try {
    for (const search of ['needle', 'from:needle']) {
      for (const order of ['asc', 'desc'] as const) {
        const ids: string[] = [];
        let cursor: MessagePageCursor | undefined;
        for (let pageNumber: number = 0; pageNumber < 12; pageNumber++) {
          const page: Awaited<ReturnType<typeof db.messages.listMessagesPage>> =
            await db.messages.listMessagesPage({
              ownerUserId: BOOTSTRAP_OWNER_ID,
              accountId: 'search-pages',
              groupId: 'group',
              search,
              order,
              limit: 4,
              cursor,
            });
          ids.push(...page.messages.map((message) => String(message.messageId)));
          cursor = page.nextCursor;
          if (!cursor) break;
        }
        assert.equal(cursor, undefined, 'pagination must terminate');
        const expected: number[] = Array.from({ length: 40 }, (_, index) => index + 1).filter(
          (id) => id % 2 === 0 || (search === 'needle' && id <= 10),
        );
        if (order === 'desc') expected.reverse();
        assert.deepEqual(ids, expected.map(String));
      }
    }
    const bounded: Awaited<ReturnType<typeof db.messages.listMessagesPage>> =
      await db.messages.listMessagesPage({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'search-pages',
        groupId: 'group',
        search: 'needle',
        fromTs: 15,
        toTs: 25,
        limit: 4,
      });
    assert.deepEqual(
      bounded.messages.map((message) => message.messageId),
      ['24', '22', '20', '18'],
    );
  } finally {
    await db.close();
  }
});

test('candidate limits do not discard older AND matches or relevance-ranked results', async () => {
  const db: ChatDatabase = await fixture();
  try {
    const conjunction: Awaited<ReturnType<typeof db.messages.listMessagesPage>> =
      await db.messages.listMessagesPage({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'search-pages',
        groupId: 'group',
        search: 'alpha AND beta',
        limit: 3,
      });
    assert.deepEqual(
      conjunction.messages.map((message) => message.messageId),
      ['10', '9', '8'],
    );
    const ranked: Awaited<ReturnType<typeof db.messages.listMessagesPage>> =
      await db.messages.listMessagesPage({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'search-pages',
        groupId: 'group',
        search: 'alpha',
        sort: 'relevance',
        limit: 3,
      });
    assert.equal(ranked.messages[0]?.messageId, '1');
    assert.ok(Number(ranked.messages[0]?._searchScore) > Number(ranked.messages[1]?._searchScore));
  } finally {
    await db.close();
  }
});

test('sender OR pages terminate without repeating either branch in both directions', async () => {
  const db: ChatDatabase = await fixture();
  try {
    for (const search of [
      'from:needle OR from:Other',
      'from:needle || from:Other',
      'from:needle OR (alpha AND beta)',
      '(from:needle OR from:Other) AND beta',
    ]) {
      for (const order of ['asc', 'desc'] as const) {
        const actual: string[] = [];
        let cursor: MessagePageCursor | undefined;
        for (let attempt: number = 0; attempt < 15; attempt++) {
          const page: Awaited<ReturnType<typeof db.messages.listMessagesPage>> =
            await db.messages.listMessagesPage({
              ownerUserId: BOOTSTRAP_OWNER_ID,
              accountId: 'search-pages',
              groupId: 'group',
              search,
              order,
              limit: 4,
              cursor,
            });
          actual.push(...page.messages.map((message) => String(message.messageId)));
          cursor = page.nextCursor;
          if (!cursor) break;
        }
        assert.equal(cursor, undefined, `${search} must terminate (${order})`);
        const expected: number[] = Array.from({ length: 40 }, (_, index) => index + 1).filter((id) =>
          search.includes('AND beta') && !search.includes('(alpha')
            ? id <= 10 || id > 25
            : search.includes('(alpha')
              ? id % 2 === 0 || id <= 10
              : true,
        );
        if (order === 'desc') expected.reverse();
        assert.deepEqual(actual, expected.map(String), `${search} (${order})`);
      }
    }
  } finally {
    await db.close();
  }
});

test('mixed OR applies account, group and date guards to both branches', async () => {
  const db: ChatDatabase = await fixture();
  try {
    await db.groups.upsertGroup('search-pages', 'outside', 'Outside group');
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'outside-account',
      profileDir: '/tmp/outside-account',
    });
    await db.groups.upsertGroup('outside-account', 'group', 'Outside account');
    for (const [accountId, groupId, messageId, messageTime] of [
      ['search-pages', 'group', '17', 17],
      ['search-pages', 'group', '13', 13],
      ['search-pages', 'outside', '100', 100],
      ['outside-account', 'group', '200', 200],
    ] as const) {
      await db.messages.upsertMessage({
        accountId,
        groupId,
        messageId,
        messageTime,
        senderUid: 'u2',
        senderName: 'Other',
        content: 'image',
        mediaType: 1,
        rawJson: {},
      });
    }
    const page: Awaited<ReturnType<typeof db.messages.listMessagesPage>> = await db.messages.listMessagesPage(
      {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'search-pages',
        groupId: 'group',
        fromTs: 15,
        toTs: 25,
        search: 'from:needle OR msgtype:img',
        limit: 4,
      },
    );
    assert.deepEqual(
      page.messages.map((message) => message.messageId),
      ['24', '22', '20', '18'],
    );
    const next: Awaited<ReturnType<typeof db.messages.listMessagesPage>> = await db.messages.listMessagesPage(
      {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'search-pages',
        groupId: 'group',
        fromTs: 15,
        toTs: 25,
        search: 'from:needle OR msgtype:img',
        limit: 4,
        cursor: page.nextCursor,
      },
    );
    assert.deepEqual(
      next.messages.map((message) => message.messageId),
      ['17', '16'],
    );
    assert.equal(next.nextCursor, undefined);
  } finally {
    await db.close();
  }
});
