import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../index.js';
import { createTestDatabase } from '../testing.js';
import { BOOTSTRAP_OWNER_ID } from '../ownership.js';

describe('user message stats have one system-message policy', () => {
  let db: ChatDatabase, otherOwner: string;
  before(async () => {
    db = await createTestDatabase();
    await db.auth.register({
      username: 'stats-owner',
      passwordHash: 'test-only',
      registrationEnabled: false,
    });
    otherOwner = (
      await db.auth.register({
        username: 'stats-other',
        passwordHash: 'test-only',
        registrationEnabled: true,
      })
    ).id;
    await db.accounts.upsertAccount({
      accountId: 'stats-account',
      ownerUserId: BOOTSTRAP_OWNER_ID,
      profileDir: '/tmp/stats-policy',
    });
    await db.accounts.upsertAccount({
      accountId: 'stats-foreign',
      ownerUserId: otherOwner,
      profileDir: '/tmp/stats-foreign',
    });
    await db.groups.upsertGroup('stats-account', 'g1', 'Synthetic group');
    await db.groups.upsertGroup('stats-account', 'g2', 'Other synthetic group');
    await db.groups.upsertGroup('stats-foreign', 'g1', 'Foreign synthetic group');
    for (const input of [
      {
        accountId: 'stats-account',
        groupId: 'g1',
        messageId: '1',
        senderUid: 'author',
        senderName: 'Author',
        messageTime: 100,
        isSystem: false,
        messageKind: 'user_message',
      },
      {
        accountId: 'stats-account',
        groupId: 'g1',
        messageId: '2',
        senderUid: 'author',
        senderName: 'ZZ System',
        messageTime: 110,
        isSystem: true,
        messageKind: 'system_notice',
      },
      {
        accountId: 'stats-account',
        groupId: 'g1',
        messageId: '3',
        senderUid: 'other',
        senderName: 'Other',
        messageTime: 120,
        isSystem: false,
        messageKind: 'user_message',
      },
      {
        accountId: 'stats-account',
        groupId: 'g2',
        messageId: '4',
        senderUid: 'author',
        senderName: 'Author',
        messageTime: 200,
        isSystem: false,
        messageKind: 'user_message',
      },
      {
        accountId: 'stats-foreign',
        groupId: 'g1',
        messageId: '5',
        senderUid: 'author',
        senderName: 'Foreign',
        messageTime: 100,
        isSystem: false,
        messageKind: 'user_message',
      },
    ] as const)
      await db.messages.upsertMessage({ ...input, content: 'Synthetic message', rawJson: {} });
  });
  after(async () => {
    await db?.close();
  });
  test('a full date range matches all-date rankings, names and last-message times', async () => {
    const all: Awaited<ReturnType<typeof db.messages.getUserMessageStats>> =
      await db.messages.getUserMessageStats('stats-account', 'g1', {
        ownerUserId: BOOTSTRAP_OWNER_ID,
      });
    const ranged: Awaited<ReturnType<typeof db.messages.getUserMessageStats>> =
      await db.messages.getUserMessageStats('stats-account', 'g1', {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        fromTs: 0,
        toTs: 1000,
      });
    assert.deepEqual(ranged, all);
    assert.equal(
      ranged.reduce((n, r) => n + r.msgCount, 0),
      2,
    );
    assert.deepEqual(
      ranged.find((r) => r.uid === 'author'),
      { uid: 'author', screenName: 'Author', msgCount: 1, lastMessageTime: 100 },
    );
  });
  test('account-wide and paginated date ranges retain the same exclusion policy', async () => {
    const all: Awaited<ReturnType<typeof db.messages.getUserMessageStats>> =
      await db.messages.getUserMessageStats('stats-account', undefined, {
        ownerUserId: BOOTSTRAP_OWNER_ID,
      });
    const ranged: Awaited<ReturnType<typeof db.messages.getUserMessageStats>> =
      await db.messages.getUserMessageStats('stats-account', undefined, {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        fromTs: 0,
        toTs: 1000,
      });
    assert.deepEqual(ranged, all);
    assert.equal(ranged.find((r) => r.uid === 'author')?.msgCount, 2);
    const page: Awaited<ReturnType<typeof db.messages.getUserMessageStats>> =
      await db.messages.getUserMessageStats('stats-account', 'g1', {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        fromTs: 0,
        toTs: 1000,
        limit: 1,
        offset: 1,
      });
    assert.equal(page.length, 1);
    assert.equal(page[0].msgCount, 1);
  });
  test('raw timelines retain system records while filtered timelines agree with rankings', async () => {
    const args: { ownerUserId: string; fromTs: number; toTs: number; timezone: string } = {
      ownerUserId: BOOTSTRAP_OWNER_ID,
      fromTs: 0,
      toTs: 1000,
      timezone: 'UTC',
    };
    const raw: Awaited<ReturnType<typeof db.messages.getMessageTimeSeries>> =
      await db.messages.getMessageTimeSeries('daily', 'stats-account', 'g1', args);
    const chat: Awaited<ReturnType<typeof db.messages.getMessageTimeSeries>> =
      await db.messages.getMessageTimeSeries('daily', 'stats-account', 'g1', {
        ...args,
        search: 'NOT msgtype:system',
      });
    assert.equal(
      raw.reduce((n, r) => n + r.count, 0),
      3,
    );
    assert.equal(
      chat.reduce((n, r) => n + r.count, 0),
      2,
    );
    assert.deepEqual(
      await db.messages.getUserMessageStats('stats-foreign', 'g1', {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        fromTs: 0,
        toTs: 1000,
      }),
      [],
    );
  });
});

test('date rankings retain long UIDs and scope historical name fallbacks to the page and range', async () => {
  const db: ChatDatabase = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'stats-edge',
      profileDir: '/tmp/stats-edge',
    });
    await db.groups.upsertGroup('stats-edge', 'g', 'Stats edge cases');
    const longUid: string = 'long-user-'.repeat(300);
    for (const [id, uid, name, time, system] of [
      ['1', 'short', 'In range', 100, false],
      ['2', longUid, 'Long user', 110, false],
      ['3', 'short', 'ZZ Outside range', 900, false],
      ['4', 'short', 'ZZ System', 120, true],
      ['5', '', 'Blank UID', 120, false],
    ] as const)
      await db.messages.upsertMessage({
        accountId: 'stats-edge',
        groupId: 'g',
        messageId: id,
        senderUid: uid,
        senderName: name,
        messageTime: time,
        isSystem: system,
        rawJson: {},
      });
    const all: Awaited<ReturnType<typeof db.messages.getUserMessageStats>> =
      await db.messages.getUserMessageStats('stats-edge', 'g', {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        fromTs: 0,
        toTs: 200,
      });
    assert.equal(all.length, 2);
    assert.deepEqual(
      all.find((r) => r.uid === longUid),
      {
        uid: longUid,
        screenName: 'Long user',
        msgCount: 1,
        lastMessageTime: 110,
      },
    );
    assert.deepEqual(
      all.find((r) => r.uid === 'short'),
      {
        uid: 'short',
        screenName: 'In range',
        msgCount: 1,
        lastMessageTime: 100,
      },
    );
    for (let offset: number = 0; offset < 2; offset++) {
      assert.deepEqual(
        await db.messages.getUserMessageStats('stats-edge', undefined, {
          ownerUserId: BOOTSTRAP_OWNER_ID,
          fromTs: 0,
          toTs: 200,
          offset,
          limit: 1,
        }),
        all.slice(offset, offset + 1),
      );
    }
  } finally {
    await db.close();
  }
});
