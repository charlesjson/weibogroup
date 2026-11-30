import { BOOTSTRAP_OWNER_ID } from './db/ownership.js';
/**
 * Integration tests for ChatDatabase — run against an in-memory PostgreSQL-compatible database.
 *   npx tsx --test src/db.test.ts
 */
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ChatDatabase } from './db/index.js';
import { createTestDatabase, createTestNotificationChannel } from './db/testing.js';
import type { AccountListItem } from './db/repo/accounts.js';
import type { GapRecord, HistoryJobRecord } from './db/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function makeDb(): Promise<ChatDatabase> {
  return createTestDatabase();
}

async function seedAccount(
  db: ChatDatabase,
  accountId = 'acc1',
  ownerUserId = BOOTSTRAP_OWNER_ID,
): Promise<void> {
  await db.accounts.upsertAccount({
    ownerUserId,
    accountId,
    profileDir: `/tmp/test-${accountId}`,
  });
}

async function registerTestOwner(db: ChatDatabase, username: string): Promise<string> {
  return (
    await db.auth.register({
      username,
      passwordHash: 'test-only-password-hash',
      registrationEnabled: true,
    })
  ).id;
}

async function seedGroup(
  db: ChatDatabase,
  accountId = 'acc1',
  groupId = 'g1',
  name = 'Group',
): Promise<void> {
  await db.groups.upsertGroup(accountId, groupId, name);
}

/**
 * Inserts `count` messages with IDs (i*100), times (i*1000), alternating senders Alice/Bob.
 */
async function seedMessages(db: ChatDatabase, accountId = 'acc1', groupId = 'g1', count = 5): Promise<void> {
  for (let i: number = 1; i <= count; i++) {
    await db.messages.upsertMessage({
      accountId,
      groupId,
      messageId: String(i * 100),
      messageTime: i * 1000,
      senderUid: `u${i}`,
      senderName: i % 2 === 0 ? 'Alice' : 'Bob',
      content: `hello world ${i}`,
      rawJson: {},
    });
  }
}

describe('listAccounts', () => {
  test('counts composite message keys without delimiter collisions', async () => {
    const db: ChatDatabase = await makeDb();
    try {
      await seedAccount(db);
      await seedGroup(db, 'acc1', 'a', 'A');
      await seedGroup(db, 'acc1', 'a:b', 'A:B');
      await db.messages.upsertMessage({
        accountId: 'acc1',
        groupId: 'a',
        messageId: 'b:c',
        messageTime: 1,
        rawJson: {},
      });
      await db.messages.upsertMessage({
        accountId: 'acc1',
        groupId: 'a:b',
        messageId: 'c',
        messageTime: 2,
        rawJson: {},
      });

      const account: AccountListItem | undefined = (await db.accounts.listAccounts()).find(
        (row) => row.accountId === 'acc1',
      );
      assert.equal(account?.groupCount, 2);
      assert.equal(account?.messageCount, 2);
    } finally {
      await db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// listMessages
// ---------------------------------------------------------------------------

describe('listMessages', () => {
  test('orders numeric message IDs correctly beyond forty digits', async () => {
    const db: ChatDatabase = await makeDb();
    try {
      await seedAccount(db);
      await seedGroup(db);
      const fortyOneDigits: string = '9'.repeat(41);
      const fortyTwoDigits: string = '1'.repeat(42);
      await db.messages.upsertMessage({
        accountId: 'acc1',
        groupId: 'g1',
        messageId: fortyOneDigits,
        rawJson: {},
      });
      await db.messages.upsertMessage({
        accountId: 'acc1',
        groupId: 'g1',
        messageId: fortyTwoDigits,
        rawJson: {},
      });
      assert.equal(await db.messages.newestMessageId('acc1', 'g1'), fortyTwoDigits);
      assert.equal(await db.messages.oldestMessageId('acc1', 'g1'), fortyOneDigits);
    } finally {
      await db.close();
    }
  });

  test('null-time rows do not displace newer rows from a limited result', async () => {
    const db: ChatDatabase = await makeDb();
    try {
      await seedAccount(db);
      await seedGroup(db);
      await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: 'null', rawJson: {} });
      await db.messages.upsertMessage({
        accountId: 'acc1',
        groupId: 'g1',
        messageId: 'timed',
        messageTime: 10,
        rawJson: {},
      });
      const rows: Record<string, unknown>[] = await db.messages.listMessages({
        accountId: 'acc1',
        groupId: 'g1',
        limit: 1,
      });
      assert.deepEqual(
        rows.map((row) => row.messageId),
        ['timed'],
      );
    } finally {
      await db.close();
    }
  });

  test('returns all messages sorted ASC by time', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    assert.equal(msgs.length, 5);
    assert.equal(msgs[0].messageId, '100');
    assert.equal(msgs[4].messageId, '500');
    await db.close();
  });

  test('limit selects most-recent N then returns ASC', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 3,
    });
    assert.equal(msgs.length, 3);
    assert.equal(msgs[0].messageId, '300'); // oldest of the 3 most-recent
    assert.equal(msgs[2].messageId, '500');
    await db.close();
  });

  test('excludes soft-deleted messages', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    await db.messages.deleteMessages('acc1', 'g1');
    assert.equal((await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 })).length, 0);
    await db.close();
  });

  test('scopes to accountId + groupId', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await db.groups.upsertGroup('acc1', 'g1', 'G1');
    await db.groups.upsertGroup('acc1', 'g2', 'G2');
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1000,
      content: 'a',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g2',
      messageId: '2',
      messageTime: 2000,
      content: 'b',
      rawJson: {},
    });
    assert.equal((await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 })).length, 1);
    assert.equal((await db.messages.listMessages({ accountId: 'acc1', groupId: 'g2', limit: 10 })).length, 1);
    await db.close();
  });

  test('text search matches content', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      search: 'world 3',
      limit: 10,
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].messageId, '300');
    await db.close();
  });

  test('supports boolean operators within one message and quoted escaped text', async () => {
    const db: ChatDatabase = await makeDb();
    try {
      await seedAccount(db);
      await seedGroup(db);
      const messages = [
        ['1', '辅酶和养生牌'],
        ['2', '只有辅酶'],
        ['3', '只有养生'],
        ['4', '只有牌'],
        ['5', '他说"你好"'],
      ] as const;
      for (const [messageId, content] of messages) {
        await db.messages.upsertMessage({
          accountId: 'acc1',
          groupId: 'g1',
          messageId,
          messageTime: Number(messageId),
          content,
          rawJson: {},
        });
      }
      await db.messages.upsertMessage({
        accountId: 'acc1',
        groupId: 'g1',
        messageId: '6',
        messageTime: 6,
        rawJson: {},
      });
      assert.deepEqual(
        (
          await db.messages.listMessages({
            accountId: 'acc1',
            groupId: 'g1',
            search: '辅酶 || 养生',
            limit: 20,
          })
        ).map((message) => message.messageId),
        ['1', '2', '3'],
      );
      assert.deepEqual(
        (
          await db.messages.listMessages({
            accountId: 'acc1',
            groupId: 'g1',
            search: '辅酶 && 牌',
            limit: 20,
          })
        ).map((message) => message.messageId),
        ['1'],
      );
      assert.deepEqual(
        (
          await db.messages.listMessages({
            accountId: 'acc1',
            groupId: 'g1',
            search: '辅酶 AND NOT 养生',
            limit: 20,
          })
        ).map((message) => message.messageId),
        ['2'],
      );
      assert.deepEqual(
        (
          await db.messages.listMessages({
            accountId: 'acc1',
            groupId: 'g1',
            search: '"他说\\"你好\\""',
            limit: 20,
          })
        ).map((message) => message.messageId),
        ['5'],
      );
      assert.deepEqual(
        (
          await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', search: 'NOT 辅酶', limit: 20 })
        ).map((message) => message.messageId),
        ['3', '4', '5', '6'],
      );
    } finally {
      await db.close();
    }
  });

  test('text search matches sender name', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    // Alice sends messages 200, 400
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      search: 'Alice',
      limit: 10,
    });
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].messageId, '200');
    assert.equal(msgs[1].messageId, '400');
    await db.close();
  });

  test('text search matches the canonical user name when the message name is missing', async () => {
    const db: ChatDatabase = await makeDb();
    try {
      await seedAccount(db);
      await seedGroup(db);
      await db.messages.upsertUser({
        accountId: 'acc1',
        uid: 'canonical-user',
        screenName: 'Canonical Alice',
        rawJson: {},
      });
      await db.messages.upsertMessage({
        accountId: 'acc1',
        groupId: 'g1',
        messageId: '600',
        messageTime: 6000,
        senderUid: 'canonical-user',
        content: 'hello',
        rawJson: {},
      });
      const msgs: Record<string, unknown>[] = await db.messages.listMessages({
        accountId: 'acc1',
        groupId: 'g1',
        search: 'Canonical Alice',
        limit: 10,
      });
      assert.deepEqual(
        msgs.map((message) => message.messageId),
        ['600'],
      );
      assert.equal(msgs[0]?.senderName, 'Canonical Alice');
      const ranked: Awaited<ReturnType<typeof db.messages.listMessagesPage>> =
        await db.messages.listMessagesPage({
          accountId: 'acc1',
          groupId: 'g1',
          search: 'Canonical Alice',
          sort: 'relevance',
          order: 'desc',
          limit: 10,
        });
      assert.equal(ranked.messages[0]?.messageId, '600');
      assert.ok(Number(ranked.messages[0]?._searchScore) > 0);
    } finally {
      await db.close();
    }
  });

  test('from: prefix filters by sender name', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    // Bob sends messages 100, 300, 500
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      search: 'from:Bob',
      limit: 10,
    });
    assert.equal(msgs.length, 3);
    assert.deepEqual(
      msgs.map((m) => m.messageId),
      ['100', '300', '500'],
    );
    await db.close();
  });

  test('from: prefix directly matches a sender UID without a scraped profile', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);

    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      search: 'from:u2',
      limit: 10,
    });

    assert.deepEqual(
      msgs.map((message) => message.messageId),
      ['200'],
    );
    await db.close();
  });

  test('from: prefix supports quoted sender names with spaces', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '600',
      messageTime: 6000,
      senderUid: 'u6',
      senderName: 'Alice Smith',
      content: 'hello world 6',
      rawJson: {},
    });
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      search: 'from:"Alice Smith"',
      limit: 10,
    });
    assert.deepEqual(
      msgs.map((message) => message.messageId),
      ['600'],
    );
    await db.close();
  });

  test('search combined from: and text term', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    // from:Alice AND "world 4" -> only message 400
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      search: 'from:Alice && "world 4"',
      limit: 10,
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].messageId, '400');
    await db.close();
  });

  test('msgtype:img filters messages by image media type', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '700',
      messageTime: 7000,
      senderUid: 'u7',
      senderName: 'Alice',
      content: '分享图片',
      mediaType: 1,
      rawJson: {},
    });
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      search: 'msgtype:img',
      limit: 10,
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].messageId, '700');
    await db.close();
  });

  test('msgtype:video filters messages by video media type', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '800',
      messageTime: 8000,
      senderUid: 'u8',
      senderName: 'Bob',
      content: '分享视频',
      mediaType: 10,
      rawJson: {},
    });
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      search: 'msgtype:video',
      limit: 10,
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].messageId, '800');
    await db.close();
  });

  test('msgtype:system filters system messages', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '900',
      messageTime: 9000,
      senderUid: 'u9',
      senderName: '粉丝群',
      content: '谨防诈骗',
      isSystem: true,
      messageKind: 'system_notice',
      rawJson: {},
    });
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      search: 'msgtype:system',
      limit: 10,
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].messageId, '900');
    await db.close();
  });

  test('msgtype: can combine with text search', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '700',
      messageTime: 7000,
      senderUid: 'u7',
      senderName: 'Alice',
      content: '看这张图',
      mediaType: 1,
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '701',
      messageTime: 7010,
      senderUid: 'u8',
      senderName: 'Bob',
      content: '看这张图',
      mediaType: 1,
      rawJson: {},
    });
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      search: 'msgtype:img Alice',
      limit: 10,
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].messageId, '700');
    await db.close();
  });

  test('preserves original content when Weibo rewrites a message into a recall placeholder', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1000,
      content: '[doge][doge]',
      messageType: 1,
      mediaType: 0,
      rawJson: { content: '[doge][doge]', type: 1 },
    });

    const firstRecall: Awaited<ReturnType<typeof db.messages.upsertMessage>> =
      await db.messages.upsertMessage({
        accountId: 'acc1',
        groupId: 'g1',
        messageId: '1',
        messageTime: 1000,
        content: '你撤回了一条消息',
        messageType: 344,
        subType: 101,
        recallStatus: 0,
        mediaType: 0,
        rawJson: {
          content: '你撤回了一条消息',
          template: '你撤回了一条消息',
          type: 344,
          sub_type: 101,
          recall_status: 0,
        },
      });
    const repeatedRecall: Awaited<ReturnType<typeof db.messages.upsertMessage>> =
      await db.messages.upsertMessage({
        accountId: 'acc1',
        groupId: 'g1',
        messageId: '1',
        messageTime: 1000,
        content: '你撤回了一条消息',
        messageType: 344,
        subType: 101,
        recallStatus: 0,
        mediaType: 0,
        rawJson: {
          content: '你撤回了一条消息',
          template: '你撤回了一条消息',
          type: 344,
          sub_type: 101,
          recall_status: 0,
        },
      });

    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    assert.equal(firstRecall.changed, true);
    assert.equal(
      repeatedRecall.changed,
      false,
      'an identical recall placeholder must not rewrite the preserved row',
    );
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].content, '[doge][doge]');
    assert.equal(msgs[0].isRecalled, 1);
    assert.equal(
      Number(msgs[0].isSystem),
      0,
      'a recall envelope must not flip a preserved user message to a system notice',
    );
    assert.equal(msgs[0].messageKind, 'user_message');
    assert.deepEqual(
      msgs[0].rawJson,
      { content: '[doge][doge]', type: 1 },
      'a recall envelope must not replace the original raw payload',
    );
    await db.close();
  });

  test('isRecalled flag survives a subsequent re-poll of the same message slot', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    // 1. Insert original message
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1000,
      content: '[doge][doge]',
      messageType: 1,
      mediaType: 0,
      rawJson: { content: '[doge][doge]', type: 1 },
    });
    // 2. Recall placeholder arrives → isRecalled = 1
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1000,
      content: '你撤回了一条消息',
      messageType: 344,
      subType: 101,
      recallStatus: 0,
      mediaType: 0,
      rawJson: { content: '你撤回了一条消息', type: 344, sub_type: 101, recall_status: 0 },
    });
    // 3. Same message slot re-delivered by a later poll (different rawJson to trigger setWhere)
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1000,
      content: '[doge][doge]',
      messageType: 1,
      mediaType: 0,
      rawJson: { content: '[doge][doge]', type: 1, repoll: true },
    });
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].isRecalled, 1, 'isRecalled must not be cleared by a re-poll');
    assert.equal(msgs[0].content, '[doge][doge]');
    await db.close();
  });

  test('original subType is preserved when a recall placeholder arrives', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    // Original message with a meaningful subType (e.g. 2)
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1000,
      content: 'hello',
      messageType: 1,
      subType: 2,
      mediaType: 0,
      rawJson: { content: 'hello', type: 1, sub_type: 2 },
    });
    // Recall placeholder arrives
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1000,
      content: '你撤回了一条消息',
      messageType: 344,
      subType: 101,
      recallStatus: 0,
      mediaType: 0,
      rawJson: { content: '你撤回了一条消息', type: 344, sub_type: 101, recall_status: 0 },
    });
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].subType, 2, 'original subType must not be clobbered with 101');
    assert.equal(msgs[0].isRecalled, 1);
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// messageWindow
// ---------------------------------------------------------------------------

describe('messageWindow', () => {
  test('initial load returns most-recent N messages sorted ASC', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db); // ids 100–500
    const msgs: Record<string, unknown>[] = await db.messages.messageWindow({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 3,
    });
    assert.equal(msgs.length, 3);
    assert.equal(msgs[0].messageId, '300');
    assert.equal(msgs[2].messageId, '500');
    await db.close();
  });

  test('beforeMessageId returns older messages excluding cursor', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    const msgs: Record<string, unknown>[] = await db.messages.messageWindow({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
      beforeMessageId: '300',
    });
    assert.deepEqual(
      msgs.map((m) => m.messageId),
      ['100', '200'],
    );
    await db.close();
  });

  test('afterMessageId returns newer messages excluding cursor', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    const msgs: Record<string, unknown>[] = await db.messages.messageWindow({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
      afterMessageId: '300',
    });
    assert.deepEqual(
      msgs.map((m) => m.messageId),
      ['400', '500'],
    );
    await db.close();
  });

  test('returns empty when cursor message is not found', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    assert.equal(
      (
        await db.messages.messageWindow({
          accountId: 'acc1',
          groupId: 'g1',
          limit: 10,
          beforeMessageId: '9999',
        })
      ).length,
      0,
    );
    await db.close();
  });

  test('excludes soft-deleted messages', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    await db.messages.deleteMessages('acc1', 'g1');
    assert.equal(
      (await db.messages.messageWindow({ accountId: 'acc1', groupId: 'g1', limit: 10 })).length,
      0,
    );
    await db.close();
  });

  test('beforeMessageId respects limit', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db); // 100–500
    // before '500' → candidates are 100,200,300,400; limit 2 → most recent 2 = 300,400
    const msgs: Record<string, unknown>[] = await db.messages.messageWindow({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 2,
      beforeMessageId: '500',
    });
    assert.deepEqual(
      msgs.map((m) => m.messageId),
      ['300', '400'],
    );
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// messageContext
// ---------------------------------------------------------------------------

describe('messageContext', () => {
  test('returns messages around target including target itself', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    const msgs: Record<string, unknown>[] = await db.messages.messageContext({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '300',
      before: 2,
      after: 2,
    });
    assert.deepEqual(
      msgs.map((m) => m.messageId),
      ['100', '200', '300', '400', '500'],
    );
    await db.close();
  });

  test('clamps at history edge — target is first message', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    const msgs: Record<string, unknown>[] = await db.messages.messageContext({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '100',
      before: 5,
      after: 2,
    });
    assert.deepEqual(
      msgs.map((m) => m.messageId),
      ['100', '200', '300'],
    );
    await db.close();
  });

  test('clamps at history edge — target is last message', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    const msgs: Record<string, unknown>[] = await db.messages.messageContext({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '500',
      before: 2,
      after: 5,
    });
    assert.deepEqual(
      msgs.map((m) => m.messageId),
      ['300', '400', '500'],
    );
    await db.close();
  });

  test('returns empty for unknown messageId', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db);
    assert.equal(
      (await db.messages.messageContext({ accountId: 'acc1', groupId: 'g1', messageId: '9999' })).length,
      0,
    );
    await db.close();
  });

  test('context window skips soft-deleted neighbours', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    // IDs 100–500 with unique ids so no upsert conflict
    await seedMessages(db, 'acc1', 'g1', 5);
    // Soft-delete 200, then insert a fresh message 201 nearby
    await db.messages.deleteMessages('acc1', 'g1');
    // Fresh inserts (new IDs — no conflict with deleted ones)
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '290',
      messageTime: 2900,
      content: 'prev',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '300b',
      messageTime: 3001,
      content: 'target',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '310',
      messageTime: 3100,
      content: 'next',
      rawJson: {},
    });
    const msgs: Record<string, unknown>[] = await db.messages.messageContext({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '300b',
      before: 3,
      after: 3,
    });
    // Only non-deleted neighbours should appear
    assert.ok(msgs.every((m) => !['100', '200', '300', '400', '500'].includes(String(m.messageId))));
    assert.ok(msgs.some((m) => m.messageId === '290'));
    assert.ok(msgs.some((m) => m.messageId === '310'));
    await db.close();
  });
});

describe('owner-scoped message reads', () => {
  test('keyed, context, window and range reads exclude another owner', async () => {
    const db: ChatDatabase = await makeDb();
    try {
      const ownerA: string = await registerTestOwner(db, 'scope-owner-a');
      const ownerB: string = await registerTestOwner(db, 'scope-owner-b');
      await seedAccount(db, 'scope-own-account', ownerA);
      await seedAccount(db, 'scope-foreign-account', ownerB);
      await seedGroup(db, 'scope-own-account', 'scope-group');
      await seedGroup(db, 'scope-foreign-account', 'scope-group');
      await db.messages.upsertMessage({
        accountId: 'scope-own-account',
        groupId: 'scope-group',
        messageId: 'own-message',
        messageTime: 100,
        senderUid: 'scope-sender',
        content: 'owner A',
        rawJson: {},
      });
      await db.messages.upsertMessage({
        accountId: 'scope-foreign-account',
        groupId: 'scope-group',
        messageId: 'foreign-message',
        messageTime: 200,
        senderUid: 'scope-sender',
        content: 'owner B',
        rawJson: {},
      });

      const keyed: Record<string, unknown>[] = await db.messages.getMessagesByKeys(
        [
          { accountId: 'scope-own-account', groupId: 'scope-group', messageId: 'own-message' },
          { accountId: 'scope-foreign-account', groupId: 'scope-group', messageId: 'foreign-message' },
        ],
        ownerA,
      );
      assert.deepEqual(
        keyed.map((row) => row.messageId),
        ['own-message'],
      );

      assert.deepEqual(
        await db.messages.messageContext({
          accountId: 'scope-foreign-account',
          groupId: 'scope-group',
          messageId: 'foreign-message',
          ownerUserId: ownerA,
        }),
        [],
      );
      assert.deepEqual(
        await db.messages.messageWindow({
          accountId: 'scope-foreign-account',
          groupId: 'scope-group',
          limit: 10,
          ownerUserId: ownerA,
        }),
        [],
      );
      assert.equal(
        await db.messages.findFirstMessageInRange('scope-foreign-account', 'scope-group', 0, 300, ownerA),
        undefined,
      );
      assert.equal(
        await db.messages.findFirstMessageInRange('scope-foreign-account', 'scope-group', 0, 300, ownerB),
        'foreign-message',
      );
    } finally {
      await db.close();
    }
  });

  test('normal and per-user exports exclude another owner', async () => {
    const db: ChatDatabase = await makeDb();
    try {
      const ownerA: string = await registerTestOwner(db, 'export-owner-a');
      const ownerB: string = await registerTestOwner(db, 'export-owner-b');
      await seedAccount(db, 'export-own-account', ownerA);
      await seedAccount(db, 'export-foreign-account', ownerB);
      await seedGroup(db, 'export-own-account', 'export-group');
      await seedGroup(db, 'export-foreign-account', 'export-group');
      await db.messages.upsertMessage({
        accountId: 'export-foreign-account',
        groupId: 'export-group',
        messageId: 'foreign-export',
        messageTime: 100,
        senderUid: 'export-sender',
        senderName: 'Foreign Sender',
        content: 'private export',
        rawJson: {},
      });

      const exportRows: Awaited<ReturnType<typeof db.messages.exportMessages>> =
        await db.messages.exportMessages({
          accountId: 'export-foreign-account',
          groupId: 'export-group',
          ownerUserId: ownerA,
        });
      assert.deepEqual(exportRows, []);

      const userExport: Awaited<ReturnType<typeof db.messages.listUserMessagesForExport>> =
        await db.messages.listUserMessagesForExport({
          accountId: 'export-foreign-account',
          groupId: 'export-group',
          senderUid: 'export-sender',
          ownerUserId: ownerA,
        });
      assert.deepEqual(userExport.rows, []);
      assert.equal(userExport.truncated, false);
      assert.equal(
        (
          await db.messages.exportMessages({
            accountId: 'export-foreign-account',
            groupId: 'export-group',
            ownerUserId: ownerB,
          })
        ).length,
        1,
      );
      assert.equal(
        (
          await db.messages.listUserMessagesForExport({
            accountId: 'export-foreign-account',
            groupId: 'export-group',
            senderUid: 'export-sender',
            ownerUserId: ownerB,
          })
        ).rows.length,
        1,
      );
    } finally {
      await db.close();
    }
  });
});

describe('owner-scoped asset and stats reads', () => {
  test('asset reads isolate owners while omitted owner remains global', async () => {
    const db: ChatDatabase = await makeDb();
    try {
      const ownerA: string = await registerTestOwner(db, 'asset-owner-a');
      const ownerB: string = await registerTestOwner(db, 'asset-owner-b');
      await seedAccount(db, 'asset-own-account', ownerA);
      await seedAccount(db, 'asset-foreign-account', ownerB);
      await seedGroup(db, 'asset-own-account', 'asset-group');
      await seedGroup(db, 'asset-foreign-account', 'asset-group');
      await db.messages.upsertMessage({
        accountId: 'asset-own-account',
        groupId: 'asset-group',
        messageId: 'asset-own-message',
        messageTime: 100,
        rawJson: {},
      });
      await db.messages.upsertMessage({
        accountId: 'asset-foreign-account',
        groupId: 'asset-group',
        messageId: 'asset-foreign-message',
        messageTime: 200,
        rawJson: {},
      });
      await db.messages.upsertAsset({
        accountId: 'asset-own-account',
        groupId: 'asset-group',
        messageId: 'asset-own-message',
        assetType: 'fid',
        assetKey: 'asset-own-fid',
        rawJson: {},
      });
      await db.messages.upsertAsset({
        accountId: 'asset-foreign-account',
        groupId: 'asset-group',
        messageId: 'asset-foreign-message',
        assetType: 'fid',
        assetKey: 'asset-foreign-fid',
        rawJson: {},
      });

      const keys: {
        accountId: string;
        groupId: string;
        messageId: string;
        assetType: string;
        assetKey: string;
      }[] = [
        {
          accountId: 'asset-own-account',
          groupId: 'asset-group',
          messageId: 'asset-own-message',
          assetType: 'fid',
          assetKey: 'asset-own-fid',
        },
        {
          accountId: 'asset-foreign-account',
          groupId: 'asset-group',
          messageId: 'asset-foreign-message',
          assetType: 'fid',
          assetKey: 'asset-foreign-fid',
        },
      ];
      assert.deepEqual(
        (await db.messages.getAssetsByKeys(keys, ownerA)).map((asset) => asset.assetKey),
        ['asset-own-fid'],
      );
      assert.deepEqual(
        (await db.messages.getAssetsByKeys(keys)).map((asset) => asset.assetKey),
        ['asset-own-fid', 'asset-foreign-fid'],
      );

      assert.deepEqual(
        (await db.messages.listBrokenFidAssets({ ownerUserId: ownerA })).map((asset) => asset.accountId),
        ['asset-own-account'],
      );
      assert.deepEqual((await db.messages.listBrokenFidAssets()).map((asset) => asset.accountId).sort(), [
        'asset-foreign-account',
        'asset-own-account',
      ]);
    } finally {
      await db.close();
    }
  });

  test('admin stats isolate owners while omitted owner remains global', async () => {
    const db: ChatDatabase = await makeDb();
    try {
      const ownerA: string = await registerTestOwner(db, 'stats-owner-a');
      const ownerB: string = await registerTestOwner(db, 'stats-owner-b');
      await seedAccount(db, 'stats-own-account', ownerA);
      await seedAccount(db, 'stats-foreign-account', ownerB);
      await seedGroup(db, 'stats-own-account', 'stats-group');
      await seedGroup(db, 'stats-foreign-account', 'stats-group');
      await db.messages.upsertMessage({
        accountId: 'stats-own-account',
        groupId: 'stats-group',
        messageId: 'stats-own-message',
        messageTime: 100,
        rawJson: {},
      });
      await db.messages.upsertMessage({
        accountId: 'stats-foreign-account',
        groupId: 'stats-group',
        messageId: 'stats-foreign-message',
        messageTime: 200,
        rawJson: {},
      });
      await db.users.upsertUserProfile({ uid: 'stats-own-user', screenName: 'Own', rawJson: {} });
      await db.users.upsertUserProfile({ uid: 'stats-foreign-user', screenName: 'Foreign', rawJson: {} });
      await db.users.upsertGroupMember('stats-own-account', 'stats-group', 'stats-own-user');
      await db.users.upsertGroupMember('stats-foreign-account', 'stats-group', 'stats-foreign-user');

      assert.deepEqual(await db.messages.getAdminStats(ownerA), {
        trackedGroups: 1,
        totalMessages: 1,
        scrapedUsers: 1,
        totalMembers: 1,
      });
      assert.deepEqual(await db.messages.getAdminStats(), {
        trackedGroups: 2,
        totalMessages: 2,
        scrapedUsers: 2,
        totalMembers: 2,
      });
    } finally {
      await db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Soft delete
// ---------------------------------------------------------------------------

describe('deleteMessages (soft delete)', () => {
  test('returns count of flagged rows', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db, 'acc1', 'g1', 3);
    assert.equal(await db.messages.deleteMessages('acc1', 'g1'), 3);
    await db.close();
  });

  test('scopes deletion to specified group', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await db.groups.upsertGroup('acc1', 'g1', 'G1');
    await db.groups.upsertGroup('acc1', 'g2', 'G2');
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1,
      content: 'a',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g2',
      messageId: '2',
      messageTime: 2,
      content: 'b',
      rawJson: {},
    });
    await db.messages.deleteMessages('acc1', 'g1');
    assert.equal((await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 })).length, 0);
    assert.equal((await db.messages.listMessages({ accountId: 'acc1', groupId: 'g2', limit: 10 })).length, 1);
    await db.close();
  });

  test('without groupId soft-deletes all messages for account', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await db.groups.upsertGroup('acc1', 'g1', 'G1');
    await db.groups.upsertGroup('acc1', 'g2', 'G2');
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1,
      content: 'a',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g2',
      messageId: '2',
      messageTime: 2,
      content: 'b',
      rawJson: {},
    });
    await db.messages.deleteMessages('acc1');
    assert.equal((await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 })).length, 0);
    assert.equal((await db.messages.listMessages({ accountId: 'acc1', groupId: 'g2', limit: 10 })).length, 0);
    await db.close();
  });

  test('re-inserting a deleted message does not un-delete it (upsert preserves is_deleted)', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1000,
      content: 'original',
      rawJson: {},
    });
    await db.messages.deleteMessages('acc1', 'g1');
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1000,
      content: 'updated',
      rawJson: {},
    });
    assert.equal((await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 })).length, 0);
    await db.close();
  });

  test('getAdminStats excludes soft-deleted from totalMessages', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db, 'acc1', 'g1', 4);
    assert.equal((await db.messages.getAdminStats()).totalMessages, 4);
    await db.messages.deleteMessages('acc1', 'g1');
    assert.equal((await db.messages.getAdminStats()).totalMessages, 0);
    await db.close();
  });

  test('returns 0 when called a second time (nothing left to delete)', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db, 'acc1', 'g1', 2);
    await db.messages.deleteMessages('acc1', 'g1');
    assert.equal(await db.messages.deleteMessages('acc1', 'g1'), 0);
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// History jobs
// ---------------------------------------------------------------------------

describe('history jobs', () => {
  const fence = (owner: string, claimGeneration: number): { owner: string; claimGeneration: number } => ({
    owner,
    claimGeneration,
  });

  test('enqueue → claim → complete lifecycle', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    assert.equal(job.status, 'queued');

    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(claimed);
    assert.equal(claimed.id, job.id);
    assert.equal(claimed.status, 'running');

    const done: Awaited<ReturnType<typeof db.groups.completeHistoryJob>> = await db.groups.completeHistoryJob(
      job.id,
      { fetchedCount: 50, savedCount: 30, exhausted: false },
      fence('w1', claimed.claimGeneration),
    );
    assert.ok(done);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.fetchedCount, 50);
    assert.equal(done.savedCount, 30);
    assert.equal(done.exhausted, false);
    await db.close();
  });

  test('updateHistoryJobProgress persists live counts without completing the job', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(claimed);

    await db.groups.updateHistoryJobProgress(
      job.id,
      {
        fetchedCount: 40,
        savedCount: 25,
        cursorMid: '300',
      },
      fence('w1', claimed.claimGeneration),
    );

    const updated: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
      job.id,
    );
    assert.equal(updated?.status, 'running');
    assert.equal(updated?.fetchedCount, 40);
    assert.equal(updated?.savedCount, 25);
    assert.equal(updated?.cursorMid, '300');
    assert.equal(updated?.finishedAt, undefined);
    await db.close();
  });

  test('completeHistoryJob with error → status becomes failed', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(claimed);
    const done: Awaited<ReturnType<typeof db.groups.completeHistoryJob>> = await db.groups.completeHistoryJob(
      job.id,
      { fetchedCount: 0, savedCount: 0, exhausted: false, error: 'timeout' },
      fence('w1', claimed.claimGeneration),
    );
    assert.ok(done);
    assert.equal(done.status, 'failed');
    assert.equal(done.error, 'timeout');
    await db.close();
  });

  test('failHistoryJob marks job as failed with error message', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(claimed);
    const done: Awaited<ReturnType<typeof db.groups.failHistoryJob>> = await db.groups.failHistoryJob(
      job.id,
      'network error',
      {},
      fence('w1', claimed.claimGeneration),
    );
    assert.ok(done);
    assert.equal(done.status, 'failed');
    assert.equal(done.error, 'network error');
    await db.close();
  });

  test('history job failures bound durable error text', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(claimed);

    const done: Awaited<ReturnType<typeof db.groups.failHistoryJob>> = await db.groups.failHistoryJob(
      job.id,
      `database failure ${'x'.repeat(10_000)}`,
      {},
      fence('w1', claimed.claimGeneration),
    );

    assert.ok(done);
    assert.ok((done.error?.length ?? 0) <= 2_048);
    await db.close();
  });

  test('history job repositories reject page counts above the upstream limit', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    await assert.rejects(() => db.groups.enqueueHistoryJob('acc1', 'g1', 51), /requestCount.*1 to 50/);
    await assert.rejects(
      () => db.groups.enqueueBackfillJob('acc1', 'g1', { requestCount: 51 }),
      /requestCount.*1 to 50/,
    );
    await assert.rejects(
      () => db.groups.enqueueInitialBackfillJob('acc1', 'g1', { requestCount: 51 }),
      /requestCount.*1 to 50/,
    );
    await db.close();
  });

  test('completeHistoryJob sets exhausted flag', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(claimed);
    const done: Awaited<ReturnType<typeof db.groups.completeHistoryJob>> = await db.groups.completeHistoryJob(
      job.id,
      { fetchedCount: 5, savedCount: 5, exhausted: true },
      fence('w1', claimed.claimGeneration),
    );
    assert.ok(done);
    assert.equal(done.exhausted, true);
    await db.close();
  });

  test('enqueueHistoryJob returns existing active job to prevent duplicates', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const j1: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    const j2: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    assert.equal(j1.id, j2.id);
    await db.close();
  });

  test('enqueueHistoryJob is not deduped by an active profile sync job', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const profileSync: HistoryJobRecord = await db.groups.enqueueProfileSyncJob('acc1', 'g1');

    const manual: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);

    assert.notEqual(manual.id, profileSync.id);
    assert.equal(manual.jobKind, 'manual');
    await db.close();
  });

  test('claimNextHistoryJob returns undefined when queue is empty', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    assert.equal(await db.groups.claimDueHistoryJob('acc1', 'w1'), undefined);
    await db.close();
  });

  test('getActiveHistoryJob finds queued and running jobs', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    assert.ok(await db.groups.getActiveHistoryJob('acc1', 'g1'));

    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(claimed);
    assert.ok(await db.groups.getActiveHistoryJob('acc1', 'g1')); // still active while running

    await db.groups.completeHistoryJob(
      job.id,
      { fetchedCount: 0, savedCount: 0, exhausted: true },
      fence('w1', claimed.claimGeneration),
    );
    assert.equal(await db.groups.getActiveHistoryJob('acc1', 'g1'), undefined); // gone after completion
    await db.close();
  });

  test('listRecentHistoryJobs filters by updatedAt', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await db.groups.upsertGroup('acc1', 'g2', 'G2');
    const j1: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    const j2: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g2', 20);
    // Both updatedAt = now (in seconds). sinceUpdatedAt = 0 returns all.
    const all: Awaited<ReturnType<typeof db.groups.listRecentHistoryJobs>> =
      await db.groups.listRecentHistoryJobs(0);
    assert.ok(all.length >= 2);
    // sinceUpdatedAt far in the future returns none
    const none: Awaited<ReturnType<typeof db.groups.listRecentHistoryJobs>> =
      await db.groups.listRecentHistoryJobs(Math.floor(Date.now() / 1000) + 9999);
    assert.equal(none.length, 0);
    void j1;
    void j2;
    await db.close();
  });

  test('enqueueBackfillJob creates an unbounded backfill job', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob('acc1', 'g1', {
      requestCount: 30,
      intervalSeconds: 12,
      durationSeconds: 3600,
    });
    assert.equal(job.status, 'queued');
    assert.equal(job.jobKind, 'backfill');
    assert.equal(job.requestCount, 30);
    assert.equal(job.intervalSeconds, 12);
    assert.equal(job.durationSeconds, 3600);
    // A second request while active returns the same job (no duplicate crawl).
    const again: HistoryJobRecord = await db.groups.enqueueBackfillJob('acc1', 'g1');
    assert.equal(again.id, job.id);
    await db.close();
  });

  test('enqueueBackfillJob is not deduped by an active profile sync job', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const profileSync: HistoryJobRecord = await db.groups.enqueueProfileSyncJob('acc1', 'g1');

    const backfill: HistoryJobRecord = await db.groups.enqueueBackfillJob('acc1', 'g1');

    assert.notEqual(backfill.id, profileSync.id);
    assert.equal(backfill.jobKind, 'backfill');
    await db.close();
  });

  test('requestCancelHistoryJob cancels a queued job immediately', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob('acc1', 'g1');
    const canceled: Awaited<ReturnType<typeof db.groups.requestCancelHistoryJob>> =
      await db.groups.requestCancelHistoryJob(job.id);
    assert.equal(canceled?.status, 'canceled');
    // A canceled queued job is not claimable.
    assert.equal(await db.groups.claimDueHistoryJob('acc1', 'w1'), undefined);
    await db.close();
  });

  test('requestCancelHistoryJob flips a running job to canceling, then markHistoryJobCanceled seals it', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob('acc1', 'g1');
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(claimed);
    const asking: Awaited<ReturnType<typeof db.groups.requestCancelHistoryJob>> =
      await db.groups.requestCancelHistoryJob(job.id);
    assert.equal(asking?.status, 'canceling');
    assert.equal(await db.groups.getHistoryJobStatus(job.id), 'canceling');

    const sealed: Awaited<ReturnType<typeof db.groups.markHistoryJobCanceled>> =
      await db.groups.markHistoryJobCanceled(
        job.id,
        { fetchedCount: 40, savedCount: 25, cursorMid: '123' },
        fence('w1', claimed.claimGeneration),
      );
    assert.equal(sealed?.status, 'canceled');
    assert.equal(sealed?.fetchedCount, 40);
    assert.equal(sealed?.savedCount, 25);
    await db.close();
  });

  test('requestCancelHistoryJob cancels unleased running jobs immediately', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob('acc1', 'g1');
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(claimed);
    const future: number = Math.floor(Date.now() / 1000) + 3600;
    await db.groups.releaseHistoryJob(job.id, fence('w1', claimed.claimGeneration), {
      nextRunAt: future,
      fetchedCount: 20,
      savedCount: 10,
    });

    const canceled: Awaited<ReturnType<typeof db.groups.requestCancelHistoryJob>> =
      await db.groups.requestCancelHistoryJob(job.id);
    assert.equal(canceled?.status, 'canceled');
    assert.equal(canceled?.completionReason, 'operator');
    assert.equal(canceled?.fetchedCount, 20);
    assert.equal(canceled?.savedCount, 10);
    assert.equal(await db.groups.claimDueHistoryJob('acc1', 'w2'), undefined);
    await db.close();
  });

  test('requestCancelHistoryJob seals unleased canceling jobs immediately', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob('acc1', 'g1');
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(claimed);
    await db.groups.requestCancelHistoryJob(job.id);
    await db.groups.releaseHistoryJob(job.id, fence('w1', claimed.claimGeneration), {
      nextRunAt: Math.floor(Date.now() / 1000) + 3600,
    });

    const canceled: Awaited<ReturnType<typeof db.groups.requestCancelHistoryJob>> =
      await db.groups.requestCancelHistoryJob(job.id);
    assert.equal(canceled?.status, 'canceled');
    assert.equal(canceled?.completionReason, 'operator');
    await db.close();
  });

  test('leases: a claimed job is invisible to other workers until released', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob('acc1', 'g1');
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.equal(claimed?.id, job.id);
    assert.equal(claimed?.status, 'running');

    // Another worker cannot claim while the lease is held…
    assert.equal(await db.groups.claimDueHistoryJob('acc1', 'w2'), undefined);
    // …but the owner may re-claim its own lease (restart within the TTL).
    const reclaimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.equal(reclaimed?.id, job.id);

    // After a release with nextRunAt in the past, any worker resumes the job
    // from its persisted cursor, preserving the original startedAt.
    assert.ok(reclaimed);
    await db.groups.releaseHistoryJob(job.id, fence('w1', reclaimed.claimGeneration), {
      nextRunAt: 0,
      attempts: 0,
    });
    const resumed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w2');
    assert.equal(resumed?.id, job.id);
    assert.equal(resumed?.status, 'running');
    assert.equal(resumed?.startedAt, claimed?.startedAt);
    await db.close();
  });

  test('releaseHistoryJob persists progress and defers the next claim via nextRunAt', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob('acc1', 'g1');
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(claimed);

    const future: number = Math.floor(Date.now() / 1000) + 3600;
    const released: boolean = await db.groups.releaseHistoryJob(
      job.id,
      fence('w1', claimed.claimGeneration),
      {
        nextRunAt: future,
        fetchedCount: 40,
        savedCount: 25,
        pagesDone: 2,
        attempts: 0,
        cursorMid: '123',
      },
    );
    assert.equal(released, true);

    const row: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(job.id);
    assert.equal(row?.status, 'running');
    assert.equal(row?.fetchedCount, 40);
    assert.equal(row?.savedCount, 25);
    assert.equal(row?.pagesDone, 2);
    assert.equal(row?.cursorMid, '123');
    assert.equal(row?.leaseOwner, undefined);
    assert.equal(row?.nextRunAt, future);

    // Not due yet → no claim; the pacing lives in the queue, not in worker sleeps.
    assert.equal(await db.groups.claimDueHistoryJob('acc1', 'w1'), undefined);
    await db.close();
  });

  test('claimDueHistoryJob reclaims unleased running jobs with suspicious future nextRunAt', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob('acc1', 'g1');
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(claimed);
    const skewedFuture: number = (await db.groups.currentEpoch()) + 8 * 60 * 60;
    await db.groups.releaseHistoryJob(job.id, fence('w1', claimed.claimGeneration), {
      nextRunAt: skewedFuture,
    });

    const reclaimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w2');

    assert.equal(reclaimed?.id, job.id);
    assert.equal(reclaimed?.leaseOwner, 'w2');
    assert.ok(reclaimed?.leaseExpiresAt && reclaimed.leaseExpiresAt < skewedFuture);
    await db.close();
  });

  test('claimDueHistoryJob reclaims queued jobs with suspicious future nextRunAt', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const skewedFuture: number = (await db.groups.currentEpoch()) + 8 * 60 * 60;
    const job: HistoryJobRecord = await db.groups.enqueueProfileSyncJob('acc1', 'g1', {
      intervalSeconds: 3600,
      nextRunAt: skewedFuture,
    });

    const reclaimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');

    assert.equal(reclaimed?.id, job.id);
    assert.equal(reclaimed?.status, 'running');
    assert.equal(reclaimed?.leaseOwner, 'w1');
    await db.close();
  });

  test('claimDueHistoryJob honors a larger future reclaim grace', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: Awaited<ReturnType<typeof db.groups.enqueueCatchupJob>> = await db.groups.enqueueCatchupJob({
      accountId: 'acc1',
      groupId: 'g1',
      cursorMid: '300',
      targetMid: '200',
      sessionId: (await db.groups.createSession('acc1', 'g1', '400', '300')).id,
      requestCount: 20,
    });
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(claimed);
    const future: number = (await db.groups.currentEpoch()) + 2 * 60 * 60;
    await db.groups.releaseHistoryJob(job.id, fence('w1', claimed.claimGeneration), { nextRunAt: future });

    assert.equal(await db.groups.claimDueHistoryJob('acc1', 'w2', 120, 3 * 60 * 60), undefined);
    await db.close();
  });

  test('claimDueHistoryJob reclaims expired-lease running jobs with suspicious future nextRunAt', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const skewedFuture: number = (await db.groups.currentEpoch()) + 8 * 60 * 60;
    const job: HistoryJobRecord = await db.groups.enqueueProfileSyncJob('acc1', 'g1', {
      intervalSeconds: 3600,
      nextRunAt: skewedFuture,
    });
    // Claim with a 1s lease and let it lapse: the 2026-07-15 clock-rollback
    // shape — running, lease expired but still owned, nextRunAt hours ahead.
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1', 1);
    assert.equal(claimed?.id, job.id);
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    const reclaimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w2');
    assert.equal(reclaimed?.id, job.id);
    assert.equal(reclaimed?.leaseOwner, 'w2');
    await db.close();
  });

  test('reconcileClockSkewedHistoryJobs repairs rows stamped under a wrong host clock', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob('acc1', 'g1');
    await db.groups.claimDueHistoryJob('acc1', 'w1');

    // Simulate the −8h NTP step by reconciling with "now" eight hours before
    // the rows were written: from the corrected clock every stamp is future.
    const rollbackNow: number = (await db.groups.currentEpoch()) - 8 * 60 * 60;
    const repaired: Awaited<ReturnType<typeof db.groups.reconcileClockSkewedHistoryJobs>> =
      await db.groups.reconcileClockSkewedHistoryJobs('acc1', rollbackNow);

    assert.equal(repaired.length, 1);
    assert.equal(repaired[0].id, job.id);
    assert.ok(repaired[0].createdAt <= rollbackNow);
    assert.ok((repaired[0].startedAt ?? 0) <= rollbackNow);
    assert.ok(repaired[0].nextRunAt <= rollbackNow);
    assert.equal(repaired[0].leaseOwner, undefined); // far-future lease cleared
    // Due immediately under the corrected clock, so another worker resumes it.
    const resumed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w2');
    assert.equal(resumed?.id, job.id);
    await db.close();
  });

  test('reconcileClockSkewedHistoryJobs leaves legitimate future schedules untouched', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const now: number = await db.groups.currentEpoch();
    const job: HistoryJobRecord = await db.groups.enqueueProfileSyncJob('acc1', 'g1', {
      intervalSeconds: 86_400,
      nextRunAt: now + 86_400,
    });

    const repaired: Awaited<ReturnType<typeof db.groups.reconcileClockSkewedHistoryJobs>> =
      await db.groups.reconcileClockSkewedHistoryJobs('acc1');

    assert.equal(repaired.length, 0);
    assert.equal((await db.groups.getHistoryJob(job.id))?.nextRunAt, now + 86_400);
    await db.close();
  });

  test('reconcileClockSkewedHistoryJobs clamps schedules beyond the legitimate horizon', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const now: number = await db.groups.currentEpoch();
    await db.groups.enqueueProfileSyncJob('acc1', 'g1', {
      intervalSeconds: 3600,
      nextRunAt: now + 8 * 60 * 60,
    });

    const repaired: Awaited<ReturnType<typeof db.groups.reconcileClockSkewedHistoryJobs>> =
      await db.groups.reconcileClockSkewedHistoryJobs('acc1');

    assert.equal(repaired.length, 1);
    assert.ok(repaired[0].nextRunAt <= now + 5);
    await db.close();
  });

  test('releaseHistoryJob is owner-checked (a stale worker cannot clobber a reclaimed job)', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob('acc1', 'g1');
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(claimed);
    assert.equal(
      await db.groups.releaseHistoryJob(job.id, fence('w2', claimed.claimGeneration), { nextRunAt: 0 }),
      false,
    );
    assert.equal((await db.groups.getHistoryJob(job.id))?.leaseOwner, 'w1');
    await db.close();
  });

  test('canceling jobs are claimed with top priority so operator stops seal promptly', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await db.groups.upsertGroup('acc1', 'g2', 'G2');
    const paced: HistoryJobRecord = await db.groups.enqueueBackfillJob('acc1', 'g1');
    const pacedClaim: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(pacedClaim);
    // Defer g1 far into the future so it is not due.
    await db.groups.releaseHistoryJob(paced.id, fence('w1', pacedClaim.claimGeneration), {
      nextRunAt: Math.floor(Date.now() / 1000) + 3600,
    });

    const toCancel: HistoryJobRecord = await db.groups.enqueueBackfillJob('acc1', 'g2');
    const cancelClaim: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1'); // g2 → running (only due job)
    assert.ok(cancelClaim);
    await db.groups.requestCancelHistoryJob(toCancel.id); // g2 → canceling
    await db.groups.releaseHistoryJob(toCancel.id, fence('w1', cancelClaim.claimGeneration), {
      nextRunAt: 0,
    });

    const next: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> = await db.groups.claimDueHistoryJob(
      'acc1',
      'w2',
    );
    assert.ok(next);
    assert.equal(next?.id, toCancel.id);
    assert.equal(next?.status, 'canceling');

    const sealed: Awaited<ReturnType<typeof db.groups.markHistoryJobCanceled>> =
      await db.groups.markHistoryJobCanceled(
        toCancel.id,
        { fetchedCount: 0, savedCount: 0 },
        fence('w2', next.claimGeneration),
      );
    assert.equal(sealed?.status, 'canceled');
    assert.equal(sealed?.completionReason, 'operator');
    await db.close();
  });

  test('canceling jobs bypass nextRunAt so stopped paced jobs seal promptly', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob('acc1', 'g1');
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(claimed);
    const future: number = Math.floor(Date.now() / 1000) + 3600;
    const asking: Awaited<ReturnType<typeof db.groups.requestCancelHistoryJob>> =
      await db.groups.requestCancelHistoryJob(job.id);
    assert.equal(asking?.status, 'canceling');
    await db.groups.releaseHistoryJob(job.id, fence('w1', claimed.claimGeneration), { nextRunAt: future });

    const next: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> = await db.groups.claimDueHistoryJob(
      'acc1',
      'w2',
    );
    assert.equal(next?.id, job.id);
    assert.equal(next?.status, 'canceling');
    await db.close();
  });

  test('account leases: exclusive acquire, owner renew, expired steal', async () => {
    const db: ChatDatabase = await makeDb();
    assert.equal(await db.accounts.acquireAccountLease('cfg-1', 'w1', 60), true);
    // Second worker cannot take an unexpired lease…
    assert.equal(await db.accounts.acquireAccountLease('cfg-1', 'w2', 60), false);
    // …the owner may re-acquire and renew…
    assert.equal(await db.accounts.acquireAccountLease('cfg-1', 'w1', 60), true);
    assert.equal(await db.accounts.renewAccountLease('cfg-1', 'w1', 60), true);
    assert.equal(await db.accounts.renewAccountLease('cfg-1', 'w2', 60), false);
    // …and an expired lease is stealable (simulate by acquiring with ttl 0).
    assert.equal(await db.accounts.acquireAccountLease('cfg-2', 'w1', 0), true);
    assert.equal(await db.accounts.acquireAccountLease('cfg-2', 'w2', 60), true);
    // Release frees it for anyone.
    await db.accounts.releaseAccountLease('cfg-1', 'w1');
    assert.equal(await db.accounts.acquireAccountLease('cfg-1', 'w2', 60), true);
    await db.close();
  });

  test('account leases: suspicious future expiry is stealable after clock skew', async () => {
    const db: ChatDatabase = await makeDb();
    assert.equal(await db.accounts.acquireAccountLease('cfg-skew', 'w-old', 60), true);
    const pool: { query: (text: string, values?: unknown[]) => Promise<unknown> } = (
      db as unknown as { pool: { query: (text: string, values?: unknown[]) => Promise<unknown> } }
    ).pool;
    await pool.query(
      'UPDATE account_leases SET expires_at = extract(epoch from now())::int + $2 WHERE account_id = $1',
      ['cfg-skew', 8 * 60 * 60],
    );

    assert.equal(await db.accounts.acquireAccountLease('cfg-skew', 'w-new', 60), true);
    const lease:
      | { leaseKey: string; owner: string; expiresAt: number; acquiredAt: number; updatedAt: number }
      | undefined = (await db.accounts.listAccountLeases()).find((row) => row.leaseKey === 'cfg-skew');
    assert.equal(lease?.owner, 'w-new');
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// renameAccount
// ---------------------------------------------------------------------------

describe('renameAccount', () => {
  test('cascades rename to all related tables', async () => {
    const db: ChatDatabase = await makeDb();
    const pool: { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }> } = (
      db as unknown as { pool: { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }> } }
    ).pool;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'before',
      profileDir: '/tmp/before',
    });
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'old',
      profileDir: '/tmp/old',
    });
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'after',
      profileDir: '/tmp/after',
    });
    await db.groups.upsertGroup('old', 'g1', 'G1');
    await db.messages.upsertMessage({
      accountId: 'old',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1000,
      content: 'x',
      rawJson: {},
    });
    await db.groups.createSession('old', 'g1', '1', '1');
    await pool.query(
      `INSERT INTO users (account_id, uid, screen_name, raw_json, updated_at)
       VALUES ($1, $2, $3, '{}'::jsonb, extract(epoch from now())::int)`,
      ['old', 'u1', 'User One'],
    );
    await db.users.upsertGroupMember('old', 'g1', 'u1');
    await db.messages.upsertAsset({
      accountId: 'old',
      groupId: 'g1',
      messageId: '1',
      assetType: 'image',
      assetKey: 'a1',
    });
    await db.groups.enqueueBackfillJob('old', 'g1');
    await db.commands.enqueueCommand({ accountId: 'old', groupId: 'g1', kind: 'sync-latest' });
    const onboarding: Awaited<ReturnType<typeof db.onboarding.createSession>> =
      await db.onboarding.createSession({ ownerUserId: BOOTSTRAP_OWNER_ID, mode: 'qr' });
    await db.onboarding.update(onboarding.id, { accountId: 'old', status: 'success' });
    await db.alerts.insertAlertEvent({
      accountId: 'old',
      groupId: 'g1',
      messageId: '1',
      source: 'rename-test',
      payloadJson: '{}',
    });
    const [alert]: Awaited<ReturnType<typeof db.alerts.claimPendingAlertEvents>> =
      await db.alerts.claimPendingAlertEvents(1);
    assert.ok(alert);
    const channelConfigId: number = await createTestNotificationChannel(db, 'telegram', 'rename');
    const target: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      chatId: '-rename',
    });
    const rule: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      targetId: target.id,
      keywords: ['rename'],
      sourceAccounts: ['before', 'old', 'old', 'after'],
    });
    const hitIds: Map<string, number> = await db.rules.recordRuleHits([
      {
        ruleId: rule.id,
        accountId: 'old',
        groupId: 'g1',
        messageId: '1',
        matchedKeyword: 'rename',
      },
    ]);
    await db.rules.insertPushJobs([
      {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        alertEventId: alert.id,
        platform: 'telegram',
        channelConfigId,
        ruleId: rule.id,
        targetChat: '-rename',
        ruleHitIds: [...hitIds.values()],
        alertJson: '{}',
      },
    ]);
    await pool.query(
      `INSERT INTO message_embeddings
       (account_id, group_id, message_id, model, source_revision, status, attempt_count, next_retry_at, updated_at)
       VALUES ($1, $2, $3, 'test', 1, 'pending', 0, 0, extract(epoch from now())::int)`,
      ['old', 'g1', '1'],
    );

    await db.accounts.renameAccount('old', 'new');

    assert.equal((await db.messages.listMessages({ accountId: 'old', groupId: 'g1', limit: 10 })).length, 0);
    assert.equal((await db.messages.listMessages({ accountId: 'new', groupId: 'g1', limit: 10 })).length, 1);
    assert.ok(await db.accounts.getAccount('new'));
    assert.equal(await db.accounts.getAccount('old'), undefined);
    const state: Awaited<ReturnType<typeof db.groups.getState>> = await db.groups.getState('new', 'g1');
    assert.equal(state.newestMid, '1');
    for (const table of [
      'groups',
      'users',
      'messages',
      'message_assets',
      'message_embeddings',
      'history_jobs',
      'crawl_commands',
      'crawl_sessions',
      'group_members',
      'alert_events',
      'rule_hits',
    ]) {
      const result: Awaited<ReturnType<typeof pool.query>> = await pool.query(
        `SELECT account_id FROM ${table} WHERE account_id IN ($1, $2)`,
        ['old', 'new'],
      );
      assert.ok(result.rows.length > 0, `${table} should retain renamed rows`);
      assert.ok(
        result.rows.every((row) => (row as { account_id: string }).account_id === 'new'),
        `${table} must cascade account_id`,
      );
    }
    assert.equal((await db.onboarding.getSession(onboarding.id))?.accountId, 'new');
    const [renamedRule]: Awaited<ReturnType<typeof db.rules.listRules>> = await db.rules.listRules({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      channelConfigId,
    });
    assert.deepEqual(renamedRule.sourceAccounts, ['before', 'new', 'after']);
    assert.equal((await db.rules.listRecentPushJobs({ channelConfigId })).length, 1);
    await db.close();
  });

  test('no-op when old === new', async () => {
    const db: ChatDatabase = await makeDb();
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'acc',
      profileDir: '/tmp',
    });
    await db.accounts.renameAccount('acc', 'acc');
    assert.ok(await db.accounts.getAccount('acc'));
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// listAccounts
// ---------------------------------------------------------------------------

describe('listAccounts', () => {
  test('messageCount excludes soft-deleted messages', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db, 'acc1', 'g1', 'G1');
    await seedMessages(db, 'acc1', 'g1', 3);

    let accounts: Awaited<ReturnType<typeof db.accounts.listAccounts>> = await db.accounts.listAccounts();
    assert.equal(Number(accounts[0].messageCount), 3);

    await db.messages.deleteMessages('acc1', 'g1');
    accounts = await db.accounts.listAccounts();
    assert.equal(Number(accounts[0].messageCount), 0);
    await db.close();
  });

  test('orders accounts by saved display order and paginates in that order', async () => {
    const db: ChatDatabase = await makeDb();
    for (const accountId of ['account-order-a', 'account-order-b', 'account-order-c']) {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId,
        profileDir: `/tmp/${accountId}`,
      });
    }

    assert.deepEqual(
      (await db.accounts.listAccounts())
        .filter((account) => account.accountId.startsWith('account-order-'))
        .map((account) => account.accountId),
      ['account-order-a', 'account-order-b', 'account-order-c'],
    );

    assert.equal(
      await db.accounts.setAccountOrder(
        ['account-order-c', 'account-order-a', 'account-order-b'],
        BOOTSTRAP_OWNER_ID,
      ),
      true,
    );
    const ordered: AccountListItem[] = (await db.accounts.listAccounts()).filter((account) =>
      account.accountId.startsWith('account-order-'),
    );
    assert.deepEqual(
      ordered.map((account) => account.accountId),
      ['account-order-c', 'account-order-a', 'account-order-b'],
    );
    assert.deepEqual(
      ordered.map((account) => Number(account.displayOrder)),
      [0, 1, 2],
    );

    const firstPage: Awaited<ReturnType<typeof db.accounts.listAccountsPage>> =
      await db.accounts.listAccountsPage({ limit: 2, ownerUserId: BOOTSTRAP_OWNER_ID });
    assert.deepEqual(
      firstPage.accounts.slice(0, 3).map((account) => account.accountId),
      ['account-order-c', 'account-order-a'],
    );
    assert.ok(firstPage.nextCursor);
    const secondPage: Awaited<ReturnType<typeof db.accounts.listAccountsPage>> =
      await db.accounts.listAccountsPage({
        limit: 2,
        ownerUserId: BOOTSTRAP_OWNER_ID,
        cursor: firstPage.nextCursor,
      });
    assert.ok(secondPage.accounts.some((account) => account.accountId === 'account-order-b'));
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// listGroups
// ---------------------------------------------------------------------------

describe('listGroups', () => {
  test('returns message count and time range', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db, 'acc1', 'g1', 3); // times 1000, 2000, 3000
    const groups: Record<string, unknown>[] = await db.groups.listGroups('acc1');
    assert.equal(groups.length, 1);
    assert.equal(Number(groups[0].messageCount), 3);
    assert.equal(Number(groups[0].firstMessageTime), 1000);
    assert.equal(Number(groups[0].lastMessageTime), 3000);
    await db.close();
  });

  test('messageCount excludes soft-deleted messages', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db, 'acc1', 'g1', 3);
    await db.messages.deleteMessages('acc1', 'g1');
    const groups: Record<string, unknown>[] = await db.groups.listGroups('acc1');
    assert.equal(Number(groups[0].messageCount), 0);
    await db.close();
  });

  test('includes crawl state fields when present', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await db.groups.createSession('acc1', 'g1', '500', '100');
    const g: Record<string, unknown> = (await db.groups.listGroups('acc1'))[0];
    assert.equal(g.newestMid, '500');
    assert.equal(g.oldestMid, '100');
    await db.close();
  });

  test('orders groups by saved display order with name fallback', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await db.groups.upsertGroup('acc1', 'g2', 'Beta');
    await db.groups.upsertGroup('acc1', 'g1', 'Alpha');
    await db.groups.upsertGroup('acc1', 'g3', 'Gamma');

    assert.deepEqual(
      (await db.groups.listGroups('acc1')).map((group) => group.groupId),
      ['g1', 'g2', 'g3'],
    );

    await db.groups.setGroupOrder('acc1', ['g3', 'g1', 'g2']);
    const ordered: Record<string, unknown>[] = await db.groups.listGroups('acc1');

    assert.deepEqual(
      ordered.map((group) => group.groupId),
      ['g3', 'g1', 'g2'],
    );
    assert.deepEqual(
      ordered.map((group) => Number(group.displayOrder)),
      [0, 1, 2],
    );

    await db.groups.upsertGroup('acc1', 'g4', 'Delta');
    assert.deepEqual(
      (await db.groups.listGroups('acc1')).map((group) => group.groupId),
      ['g3', 'g1', 'g2', 'g4'],
    );
    await db.close();
  });

  test('getOpenGapCounts reports unsealed gaps after the first session', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await db.groups.createSession('acc1', 'g1', '500', '100');
    await db.groups.createSession('acc1', 'g1', '900', '700');

    const gaps: Awaited<ReturnType<typeof db.groups.getOpenGapCounts>> =
      await db.groups.getOpenGapCounts('acc1');
    assert.deepEqual(gaps, [{ accountId: 'acc1', groupId: 'g1', openGapCount: 1 }]);

    await db.close();
  });

  test('advanceOldestMid only moves the stored cursor toward older messages', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await db.groups.createSession('acc1', 'g1', '500', '300');

    await db.groups.advanceOldestMid('acc1', 'g1', '400');
    assert.equal((await db.groups.getState('acc1', 'g1')).oldestMid, '300');

    await db.groups.advanceOldestMid('acc1', 'g1', '200');
    assert.equal((await db.groups.getState('acc1', 'g1')).oldestMid, '200');
    await db.close();
  });

  test('resetCrawlCursor explicitly overrides the monotonic guard', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await db.groups.createSession('acc1', 'g1', '500', '300');

    await db.groups.resetCrawlCursor('acc1', 'g1', '450');
    assert.equal((await db.groups.getState('acc1', 'g1')).oldestMid, '450');
    await db.close();
  });

  test("without accountId returns all accounts' groups", async () => {
    const db: ChatDatabase = await makeDb();
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'a1',
      profileDir: '/tmp/a',
    });
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'a2',
      profileDir: '/tmp/b',
    });
    await db.groups.upsertGroup('a1', 'g1', 'G1');
    await db.groups.upsertGroup('a2', 'g2', 'G2');
    assert.equal((await db.groups.listGroups()).length, 2);
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// listGroupRealtimeStates
// ---------------------------------------------------------------------------

describe('listGroupRealtimeStates', () => {
  test('returns newestMessageId and messageCount', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db, 'acc1', 'g1', 5); // newest time=5000, id='500'
    const states: Awaited<ReturnType<typeof db.groups.listGroupRealtimeStates>> =
      await db.groups.listGroupRealtimeStates('acc1');
    assert.equal(states.length, 1);
    assert.equal(states[0].newestMessageId, '500');
    assert.equal(states[0].messageCount, 5);
    await db.close();
  });

  test('newestMessageId excludes soft-deleted messages', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessages(db, 'acc1', 'g1', 3); // ids 100,200,300
    await db.messages.deleteMessages('acc1', 'g1');
    // Insert a fresh non-deleted message
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '50',
      messageTime: 500,
      content: 'new',
      rawJson: {},
    });
    const states: Awaited<ReturnType<typeof db.groups.listGroupRealtimeStates>> =
      await db.groups.listGroupRealtimeStates('acc1');
    assert.equal(states[0].newestMessageId, '50');
    assert.equal(states[0].messageCount, 1);
    await db.close();
  });

  test('newestMessageId uses the canonical null-time and raw-ID tie breakers', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '999',
      messageTime: undefined,
      rawJson: {},
    });
    for (const messageId of ['01', '1']) {
      await db.messages.upsertMessage({
        accountId: 'acc1',
        groupId: 'g1',
        messageId,
        messageTime: 100,
        rawJson: {},
      });
    }

    const [state]: Awaited<ReturnType<typeof db.groups.listGroupRealtimeStates>> =
      await db.groups.listGroupRealtimeStates('acc1');
    assert.equal(state.newestMessageId, '1');
    assert.equal(state.lastMessageTime, 100);
    await db.close();
  });

  test('returns undefined newestMessageId when group is empty', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const states: Awaited<ReturnType<typeof db.groups.listGroupRealtimeStates>> =
      await db.groups.listGroupRealtimeStates('acc1');
    assert.equal(states[0].newestMessageId, undefined);
    assert.equal(states[0].messageCount, 0);
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// findFirstMessageInRange
// ---------------------------------------------------------------------------

describe('findFirstMessageInRange', () => {
  test('returns the first non-deleted message within the inclusive time range', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1000,
      content: 'before',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '2',
      messageTime: 2000,
      content: 'target-a',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '3',
      messageTime: 3000,
      content: 'target-b',
      rawJson: {},
    });

    assert.equal(await db.messages.findFirstMessageInRange('acc1', 'g1', 1500, 3500), '2');
    await db.close();
  });

  test('skips soft-deleted messages in the range', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1000,
      content: 'before',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '2',
      messageTime: 2000,
      content: 'deleted',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '3',
      messageTime: 3000,
      content: 'live',
      rawJson: {},
    });
    await db.messages.deleteMessages('acc1', 'g1');
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '4',
      messageTime: 3000,
      content: 'replacement',
      rawJson: {},
    });

    assert.equal(await db.messages.findFirstMessageInRange('acc1', 'g1', 1500, 3500), '4');
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// pruneNonGroupConversations
// ---------------------------------------------------------------------------

describe('pruneNonGroupConversations', () => {
  test('deletes untracked groups that have no non-deleted messages', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await db.groups.upsertGroup('acc1', 'g1', 'G1');
    await db.groups.setGroupTracked('acc1', 'g1', false);
    assert.equal(await db.messages.pruneNonGroupConversations('acc1'), 1);
    assert.equal((await db.groups.listGroups('acc1')).length, 0);
    await db.close();
  });

  test('keeps untracked groups that have live messages', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await db.groups.upsertGroup('acc1', 'g1', 'G1');
    await db.groups.setGroupTracked('acc1', 'g1', false);
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1,
      content: 'x',
      rawJson: {},
    });
    assert.equal(await db.messages.pruneNonGroupConversations('acc1'), 0);
    await db.close();
  });

  test('prunes untracked group after all its messages are soft-deleted', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await db.groups.upsertGroup('acc1', 'g1', 'G1');
    await db.groups.setGroupTracked('acc1', 'g1', false);
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1,
      content: 'x',
      rawJson: {},
    });
    await db.messages.deleteMessages('acc1', 'g1');
    assert.equal(await db.messages.pruneNonGroupConversations('acc1'), 1);
    await db.close();
  });

  test('keeps tracked groups regardless of message count', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db); // tracked=true by default, no messages
    assert.equal(await db.messages.pruneNonGroupConversations('acc1'), 0);
    assert.equal((await db.groups.listGroups('acc1')).length, 1);
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// user profile membership filters
// ---------------------------------------------------------------------------

describe('user profile filters', () => {
  test('optional verified field uses the database-safe default', async () => {
    const db: ChatDatabase = await makeDb();
    await db.users.upsertUserProfile({ uid: 'optional-verified', screenName: 'Optional Verified' });
    const profile: Record<string, unknown> | undefined = await db.users.getUserProfile('optional-verified');
    assert.equal(profile?.uid, 'optional-verified');
    assert.equal(profile?.verified, 0);
    await db.close();
  });

  test('accountId-only list/count scope to that account and dedupe cross-group members', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db, 'acc1');
    await seedAccount(db, 'acc2');
    await seedGroup(db, 'acc1', 'g1', 'A1-G1');
    await seedGroup(db, 'acc1', 'g2', 'A1-G2');
    await seedGroup(db, 'acc2', 'g9', 'A2-G9');

    await db.users.upsertUserProfile({ uid: 'u1', screenName: 'User 1', verified: 0 });
    await db.users.upsertUserProfile({ uid: 'u2', screenName: 'User 2', verified: 0 });
    await db.users.upsertUserProfile({ uid: 'u3', screenName: 'User 3', verified: 0 });

    await db.users.upsertGroupMember('acc1', 'g1', 'u1');
    await db.users.upsertGroupMember('acc1', 'g2', 'u1');
    await db.users.upsertGroupMember('acc1', 'g1', 'u2');
    await db.users.upsertGroupMember('acc2', 'g9', 'u3');

    const profiles: Record<string, unknown>[] = await db.users.listUserProfiles({ accountId: 'acc1' });
    assert.deepEqual(profiles.map((row) => row.uid).sort(), ['u1', 'u2']);
    assert.equal(await db.users.countUserProfiles({ accountId: 'acc1' }), 2);
    await db.close();
  });

  test('accountId + groupId list/count scope to that group', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db, 'acc1');
    await seedGroup(db, 'acc1', 'g1', 'A1-G1');
    await seedGroup(db, 'acc1', 'g2', 'A1-G2');

    await db.users.upsertUserProfile({ uid: 'u1', screenName: 'User 1', verified: 0 });
    await db.users.upsertUserProfile({ uid: 'u2', screenName: 'User 2', verified: 0 });

    await db.users.upsertGroupMember('acc1', 'g1', 'u1');
    await db.users.upsertGroupMember('acc1', 'g2', 'u2');

    const profiles: Record<string, unknown>[] = await db.users.listUserProfiles({
      accountId: 'acc1',
      groupId: 'g1',
    });
    assert.deepEqual(
      profiles.map((row) => row.uid),
      ['u1'],
    );
    assert.equal(await db.users.countUserProfiles({ accountId: 'acc1', groupId: 'g1' }), 1);
    await db.close();
  });

  test('profile pagination has a stable uid tie-breaker across adjacent pages', async () => {
    const db: ChatDatabase = await makeDb();
    try {
      const uids: string[] = Array.from({ length: 8 }, (_, index) => `tie-user-${index + 1}`);
      await seedAccount(db, 'tie-account');
      await seedGroup(db, 'tie-account', 'tie-group', 'Tie group');
      for (const uid of uids) {
        await db.users.upsertUserProfile({ uid, screenName: uid, verified: 0 });
        await db.users.upsertGroupMember('tie-account', 'tie-group', uid);
      }

      const allProfiles: Record<string, unknown>[] = await db.users.listUserProfiles({
        limit: uids.length,
        offset: 0,
      });
      assert.equal(
        new Set(allProfiles.map((profile) => profile.updatedAt)).size,
        1,
        'fixture must exercise equal updatedAt values',
      );

      const expected: string[] = [...uids].sort((left, right) => right.localeCompare(left));
      for (const scope of [{}, { accountId: 'tie-account', groupId: 'tie-group' }]) {
        const pages: Record<string, unknown>[][] = await Promise.all(
          [0, 3, 6].map((offset) =>
            db.users.listUserProfiles({
              ...scope,
              limit: 3,
              offset,
            }),
          ),
        );
        const pagedUids: unknown[] = pages.flatMap((page) => page.map((profile) => profile.uid));
        assert.deepEqual(pagedUids, expected);
        assert.equal(new Set(pagedUids).size, uids.length, 'adjacent pages must not duplicate rows');
      }
    } finally {
      await db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Message assets loaded via hydrateMessageRows
// ---------------------------------------------------------------------------

describe('message assets', () => {
  test('recovers short-link relationships for historical assets within each message', async () => {
    const db: ChatDatabase = await makeDb();
    try {
      await seedAccount(db);
      await seedGroup(db);
      const sourceUrl = 'https://weibo.com/123/Ro9Yx7SBN' satisfies string;
      const status: { mid: string; text: string; user: { idstr: string; screen_name: string } } = {
        mid: '100',
        text: '归档正文',
        user: { idstr: '123', screen_name: '作者' },
      };
      for (const messageId of ['shared-1', 'shared-2']) {
        const shortUrl: string = `http://t.cn/${messageId}`;
        await db.messages.upsertMessage({
          accountId: 'acc1',
          groupId: 'g1',
          messageId,
          content: shortUrl,
          rawJson: { url_objects: [{ url_short: shortUrl, info: { url_long: sourceUrl }, status }] },
        });
        await db.messages.upsertAsset({
          accountId: 'acc1',
          groupId: 'g1',
          messageId,
          assetType: 'weibo_status',
          assetKey: '100',
          url: 'https://weibo.com/detail/100',
          rawJson: status,
        });
      }
      const rows: Record<string, unknown>[] = await db.messages.listMessages({
        accountId: 'acc1',
        groupId: 'g1',
        limit: 10,
      });
      assert.equal(rows.length, 2);
      for (const row of rows) {
        const assets = row.assets as Array<Record<string, unknown>>;
        const metadata = assets[0].metadata as Record<string, unknown>;
        assert.deepEqual(metadata.urlAliases, [`http://t.cn/${row.messageId}`, sourceUrl]);
        assert.equal(assets[0].assetKey, '100');
        assert.equal('rawJson' in assets[0], false);
      }
    } finally {
      await db.close();
    }
  });

  test('hydrates old stored posts with bounded metadata in message and asset reads', async () => {
    const db: ChatDatabase = await makeDb();
    try {
      await seedAccount(db);
      await seedGroup(db);
      await db.messages.upsertMessage({
        accountId: 'acc1',
        groupId: 'g1',
        messageId: 'rich',
        content: 'https://weibo.com/detail/100',
        rawJson: {},
      });
      await db.messages.upsertAsset({
        accountId: 'acc1',
        groupId: 'g1',
        messageId: 'rich',
        assetType: 'weibo_status',
        assetKey: '100',
        title: '摘要',
        url: 'https://weibo.com/detail/100',
        rawJson: {
          mid: '100',
          text: '摘要',
          longText: { longTextContent: '完整正文' },
          user: { screen_name: '作者', idstr: '123', verified_contact_mobile: 'private' },
        },
      });
      const rows: Record<string, unknown>[] = await db.messages.listMessages({
        accountId: 'acc1',
        groupId: 'g1',
        limit: 1,
      });
      const assets = rows[0].assets as Array<Record<string, unknown>>;
      assert.deepEqual(assets[0].metadata, {
        kind: 'post',
        text: '完整正文',
        targetUrl: 'https://weibo.com/detail/100',
        author: { name: '作者', url: 'https://weibo.com/u/123' },
      });
      assert.equal('rawJson' in assets[0], false);
      const batch: Record<string, unknown>[] = await db.messages.getAssetsByKeys([
        { accountId: 'acc1', groupId: 'g1', messageId: 'rich', assetType: 'weibo_status', assetKey: '100' },
      ]);
      assert.deepEqual(batch, assets);
      assert.equal(JSON.stringify(batch).includes('private'), false);
    } finally {
      await db.close();
    }
  });
  test('assets are attached to the correct message', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: 1000,
      content: 'pic',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '2',
      messageTime: 2000,
      content: 'text',
      rawJson: {},
    });
    await db.messages.upsertAsset({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      assetType: 'image',
      assetKey: 'img1.jpg',
      url: 'https://cdn/img1.jpg',
    });

    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const msg1: Record<string, unknown> | undefined = msgs.find((m) => m.messageId === '1');
    const msg2: Record<string, unknown> | undefined = msgs.find((m) => m.messageId === '2');
    assert.ok(msg1);
    assert.ok(msg2);
    assert.equal((msg1.assets as unknown[]).length, 1);
    assert.equal((msg2.assets as unknown[]).length, 0);
    await db.close();
  });

  test('assets span chunk boundary (>150 messages)', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    for (let i: number = 1; i <= 160; i++) {
      await db.messages.upsertMessage({
        accountId: 'acc1',
        groupId: 'g1',
        messageId: String(i),
        messageTime: i * 1000,
        content: `m${i}`,
        rawJson: {},
      });
    }
    // Attach asset to message at chunk boundary
    await db.messages.upsertAsset({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '151',
      assetType: 'image',
      assetKey: 'x.jpg',
      url: 'https://cdn/x.jpg',
    });
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 160,
    });
    const msg151: Record<string, unknown> | undefined = msgs.find((m) => m.messageId === '151');
    assert.ok(msg151);
    assert.equal((msg151.assets as unknown[]).length, 1);
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// Catch-up integrity — bug-2026-07-15 (session ordering + lease fencing)
// ---------------------------------------------------------------------------

describe('catch-up integrity (bug-2026-07-15)', () => {
  function rawPool(db: ChatDatabase): {
    query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  } {
    return (
      db as unknown as {
        pool: {
          query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
        };
      }
    ).pool;
  }

  test('defect 1: session order follows id, not a future-stamped created_at', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    // Insert three sessions in id order 1,2,3. Then stamp session 2 eight hours in
    // the future (a backward host-clock step would produce exactly this: an older
    // session with a LARGER created_at than the sessions written after the fix).
    const s1: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      'acc1',
      'g1',
      '100',
      '100',
    );
    const s2: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      'acc1',
      'g1',
      '300',
      '250',
    );
    await rawPool(db).query('UPDATE crawl_sessions SET created_at = created_at + 28800 WHERE id = $1', [
      s2.id,
    ]);
    const s3: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      'acc1',
      'g1',
      '500',
      '450',
    );

    // latestSession must be the newest INSERT (s3), not the future-stamped s2.
    const latest: Awaited<ReturnType<typeof db.groups.latestSession>> = await db.groups.latestSession(
      'acc1',
      'g1',
    );
    assert.equal(latest?.id, s3.id);

    // listSessions must be in insert (id) order, not created_at order.
    const listed: Awaited<ReturnType<typeof db.groups.listSessions>> = await db.groups.listSessions(
      'acc1',
      'g1',
    );
    assert.deepEqual(
      listed.map((s) => s.id),
      [s1.id, s2.id, s3.id],
    );

    // findGaps pairs adjacent-by-id sessions, so the gap for s3 targets s2's newest
    // and the gap for s2 targets s1's newest — the correct topology.
    const gaps: Awaited<ReturnType<typeof db.groups.findGaps>> = await db.groups.findGaps('acc1', 'g1');
    const s3gap: GapRecord | undefined = gaps.find((g) => g.sessionId === s3.id);
    assert.equal(s3gap?.targetMid, '300');
    await db.close();
  });

  test('defect 5: pruning retains the predecessor that defines an older open gap', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const predecessor: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      'acc1',
      'g1',
      '100',
      '81',
    );
    const open: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      'acc1',
      'g1',
      '300',
      '281',
    );
    await db.groups.createSession('acc1', 'g1', '400', '300'); // filled to open
    await db.groups.createSession('acc1', 'g1', '500', '400'); // filled to prior

    await db.groups.pruneOldSessions('acc1', 'g1', 2);

    const retainedIds: number[] = (await db.groups.listSessions('acc1', 'g1')).map((session) => session.id);
    assert.equal(retainedIds.includes(predecessor.id), true);
    assert.equal(retainedIds.includes(open.id), true);
    assert.deepEqual(await db.groups.findGaps('acc1', 'g1'), [
      {
        sessionId: open.id,
        cursorMid: '281',
        targetMid: '100',
      },
    ]);
    await db.close();
  });

  test('defect 2: a stale catch-up page cannot move the session cursor toward newer messages', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const session: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      'acc1',
      'g1',
      '500',
      '450',
    );

    await db.groups.updateSessionOldest(session.id, '300');
    // A page fetched by the prior lease returns late with an older view of
    // progress. The durable cursor must remain at the farthest (smallest) MID.
    await db.groups.updateSessionOldest(session.id, '350');

    assert.equal((await db.groups.latestSession('acc1', 'g1'))?.sessionOldest, '300');
    await db.close();
  });

  test('defect 2: a stale worker cannot complete a job another worker re-claimed', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);

    // Worker A claims (short lease), then its lease expires and worker B reclaims,
    // bumping the fencing generation.
    const claimA: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'worker-old', 1);
    assert.ok(claimA);
    await rawPool(db).query('UPDATE history_jobs SET lease_expires_at = 0 WHERE id = $1', [job.id]);
    const claimB: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'worker-new', 120);
    assert.ok(claimB);
    assert.equal(claimB.leaseOwner, 'worker-new');
    assert.ok(claimB.claimGeneration > claimA.claimGeneration);

    // A returns from a stale operation and tries to complete with ITS old fence.
    const stale: Awaited<ReturnType<typeof db.groups.completeHistoryJob>> =
      await db.groups.completeHistoryJob(
        job.id,
        { fetchedCount: 999, savedCount: 999, exhausted: true, completionReason: 'exhausted' },
        { owner: 'worker-old', claimGeneration: claimA.claimGeneration },
      );
    assert.equal(stale, undefined, 'stale completion must be rejected');

    // B still owns a running job with its own state intact.
    const current: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
      job.id,
    );
    assert.equal(current?.status, 'running');
    assert.equal(current?.leaseOwner, 'worker-new');
    assert.notEqual(current?.savedCount, 999);

    // B's own fence completes it.
    const done: Awaited<ReturnType<typeof db.groups.completeHistoryJob>> = await db.groups.completeHistoryJob(
      job.id,
      { fetchedCount: 10, savedCount: 8, exhausted: true, completionReason: 'exhausted' },
      { owner: 'worker-new', claimGeneration: claimB.claimGeneration },
    );
    assert.equal(done?.status, 'succeeded');
    await db.close();
  });

  test('defect 2: a stale worker cannot fail a job another worker re-claimed', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    const claimA: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'worker-old', 1);
    assert.ok(claimA);
    await rawPool(db).query('UPDATE history_jobs SET lease_expires_at = 0 WHERE id = $1', [job.id]);
    const claimB: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'worker-new', 120);
    assert.ok(claimB);

    const stale: Awaited<ReturnType<typeof db.groups.failHistoryJob>> = await db.groups.failHistoryJob(
      job.id,
      'stale error',
      {},
      { owner: 'worker-old', claimGeneration: claimA.claimGeneration },
    );
    assert.equal(stale, undefined);
    const current: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
      job.id,
    );
    assert.equal(current?.status, 'running');
    assert.equal(current?.error, undefined);
    await db.close();
  });

  test('defect 2: claim generation fences release even when the owner string is reused', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    const claimA: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'same-process', 1);
    assert.ok(claimA);
    await rawPool(db).query('UPDATE history_jobs SET lease_expires_at = 0 WHERE id = $1', [job.id]);
    const claimB: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'same-process', 120);
    assert.ok(claimB);

    assert.equal(
      await db.groups.releaseHistoryJob(
        job.id,
        { owner: 'same-process', claimGeneration: claimA.claimGeneration },
        { nextRunAt: 0, savedCount: 999, cursorMid: 'stale' },
      ),
      false,
    );
    const current: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
      job.id,
    );
    assert.equal(current?.claimGeneration, claimB.claimGeneration);
    assert.equal(current?.savedCount, 0);
    assert.equal(current?.leaseOwner, 'same-process');
    await db.close();
  });

  test('defect 2: an expired lease cannot write progress before another worker reclaims it', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    const claim: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'worker-old', 1);
    assert.ok(claim);
    await rawPool(db).query('UPDATE history_jobs SET lease_expires_at = 0 WHERE id = $1', [job.id]);

    assert.equal(
      await db.groups.updateHistoryJobProgress(
        job.id,
        { fetchedCount: 999, savedCount: 999, cursorMid: 'stale' },
        { owner: 'worker-old', claimGeneration: claim.claimGeneration },
      ),
      false,
    );
    const current: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
      job.id,
    );
    assert.equal(current?.savedCount, 0);
    assert.equal(current?.cursorMid, '0');
    await db.close();
  });

  test('defect 3: the repository rejects succeeded catch-up completion before target-reached', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await db.groups.createSession('acc1', 'g1', '100', '81');
    const session: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      'acc1',
      'g1',
      '300',
      '281',
    );
    const job: Awaited<ReturnType<typeof db.groups.enqueueCatchupJob>> = await db.groups.enqueueCatchupJob({
      accountId: 'acc1',
      groupId: 'g1',
      cursorMid: '281',
      targetMid: '100',
      sessionId: session.id,
      requestCount: 20,
    });
    const claim: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'worker', 120);
    assert.ok(claim);

    const invalid: Awaited<ReturnType<typeof db.groups.completeHistoryJob>> =
      await db.groups.completeHistoryJob(
        job.id,
        { fetchedCount: 0, savedCount: 0, exhausted: true, completionReason: 'exhausted' },
        { owner: 'worker', claimGeneration: claim.claimGeneration },
      );
    assert.equal(invalid, undefined);
    assert.equal((await db.groups.getHistoryJob(job.id))?.status, 'running');
    assert.equal((await db.groups.findGaps('acc1', 'g1')).length, 1);
    await db.close();
  });

  test('defect 6: full-host rollback repairs jobs and leases without misordering sessions', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const first: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      'acc1',
      'g1',
      '100',
      '81',
    );
    const skewed: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      'acc1',
      'g1',
      '300',
      '281',
    );
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob('acc1', 'g1');
    const claim: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'clock-old', 120);
    assert.ok(claim);
    assert.equal(await db.accounts.acquireAccountLease('cfg-clock', 'clock-old', 120), true);
    await rawPool(db).query('UPDATE crawl_sessions SET created_at = created_at + 28800 WHERE id = $1', [
      skewed.id,
    ]);
    await rawPool(db).query(
      `
      UPDATE history_jobs
      SET created_at = created_at + 28800,
          started_at = started_at + 28800,
          updated_at = updated_at + 28800,
          next_run_at = next_run_at + 28800,
          lease_expires_at = lease_expires_at + 28800
      WHERE id = $1
    `,
      [job.id],
    );
    await rawPool(db).query(
      "UPDATE account_leases SET expires_at = expires_at + 28800 WHERE account_id = 'cfg-clock'",
    );

    // The corrected clock writes a newer session with a smaller wall timestamp.
    const corrected: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      'acc1',
      'g1',
      '500',
      '481',
    );
    const repaired: Awaited<ReturnType<typeof db.groups.reconcileClockSkewedHistoryJobs>> =
      await db.groups.reconcileClockSkewedHistoryJobs('acc1');

    assert.deepEqual(
      (await db.groups.listSessions('acc1', 'g1')).map((session) => session.id),
      [first.id, skewed.id, corrected.id],
    );
    assert.equal((await db.groups.latestSession('acc1', 'g1'))?.id, corrected.id);
    assert.equal(
      repaired.some((row) => row.id === job.id),
      true,
    );
    assert.equal(await db.accounts.acquireAccountLease('cfg-clock', 'clock-new', 120), true);
    assert.equal((await db.groups.claimDueHistoryJob('acc1', 'clock-new'))?.id, job.id);
    await db.close();
  });

  test('defect 2: a stale completion cannot resurrect an operator-canceled job', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    const claimA: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob('acc1', 'worker-old', 120);
    assert.ok(claimA);

    // Operator cancels: running + leased → 'canceling'. Then the job is sealed
    // canceled by the owning worker's fence (as the quantum would).
    await db.groups.requestCancelHistoryJob(job.id);
    const sealed: Awaited<ReturnType<typeof db.groups.markHistoryJobCanceled>> =
      await db.groups.markHistoryJobCanceled(
        job.id,
        { fetchedCount: 3, savedCount: 2 },
        { owner: 'worker-old', claimGeneration: claimA.claimGeneration },
      );
    assert.equal(sealed?.status, 'canceled');

    // A stale worker's completion (same fence, but the job is no longer active)
    // must not flip it back to succeeded.
    const stale: Awaited<ReturnType<typeof db.groups.completeHistoryJob>> =
      await db.groups.completeHistoryJob(
        job.id,
        { fetchedCount: 50, savedCount: 50, exhausted: true, completionReason: 'exhausted' },
        { owner: 'worker-old', claimGeneration: claimA.claimGeneration },
      );
    assert.equal(stale, undefined);
    assert.equal((await db.groups.getHistoryJob(job.id))?.status, 'canceled');
    await db.close();
  });
});
