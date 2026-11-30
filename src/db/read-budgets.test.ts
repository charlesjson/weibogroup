import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestDatabase } from './testing.js';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';

test('large message key lookups stay within query budgets and preserve input order', async () => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'lookup',
      profileDir: '/tmp/lookup',
    });
    await db.groups.upsertGroup('lookup', 'g', 'lookup');
    for (const messageId of ['0', '21999'])
      await db.messages.upsertMessage({
        accountId: 'lookup',
        groupId: 'g',
        messageId,
        senderUid: 'u',
        senderName: 'Known',
        content: 'body',
        rawJson: {},
      });
    const keys: { accountId: string; groupId: string; messageId: string }[] = Array.from(
      { length: 22000 },
      (_, i) => ({
        accountId: 'lookup',
        groupId: 'g',
        messageId: String(i),
      }),
    );
    const rows: Record<string, unknown>[] = await db.messages.getMessagesByKeys(keys, BOOTSTRAP_OWNER_ID);
    assert.deepEqual(
      rows.map((row) => row.messageId),
      ['0', '21999'],
    );
    const senders: Awaited<ReturnType<typeof db.messages.getMessageSendersByKeys>> =
      await db.messages.getMessageSendersByKeys(keys, BOOTSTRAP_OWNER_ID);
    assert.deepEqual(
      senders.map((row) => row.messageId),
      ['0', '21999'],
    );
    assert.deepEqual(Object.keys(senders[0]).sort(), ['messageId', 'senderName', 'senderUid']);
    assert.deepEqual(await db.messages.getMessageSendersByKeys(keys.slice(0, 1), 'other-owner'), []);
  } finally {
    await db.close();
  }
});

test('group counts and indexed times follow duplicate ingestion, deletion, restoration and purge', async () => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase({ poolMax: 4 });
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'counts',
      profileDir: '/tmp/counts',
    });
    await db.groups.upsertGroup('counts', 'g', 'counts');
    const save = (id: number): Promise<{ changed: boolean; inserted: boolean }> =>
      db.messages.upsertMessage({
        accountId: 'counts',
        groupId: 'g',
        messageId: String(id),
        messageTime: id * 100,
        senderUid: 'u',
        content: 'count',
        rawJson: {},
      });
    await Promise.all([save(1), save(2), save(3)]);
    await save(2);
    const read = async (): Promise<Record<string, unknown>> =>
      (await db.groups.listGroups('counts', BOOTSTRAP_OWNER_ID))[0]!;
    const assertCounts = async (expected: number): Promise<void> => {
      assert.equal((await read()).messageCount, expected);
      assert.equal(
        (await db.accounts.listAccounts({ ownerUserId: BOOTSTRAP_OWNER_ID }))[0]?.messageCount,
        expected,
      );
      assert.equal(
        (await db.accounts.listAccountsPage({ ownerUserId: BOOTSTRAP_OWNER_ID, limit: 1 })).accounts[0]
          ?.messageCount,
        expected,
      );
      assert.equal((await db.messages.getAdminStats(BOOTSTRAP_OWNER_ID)).totalMessages, expected);
    };
    await assertCounts(3);
    assert.equal((await read()).firstMessageTime, 100);
    assert.equal((await read()).lastMessageTime, 300);
    await db.messages.deleteMessages('counts', 'g', BOOTSTRAP_OWNER_ID);
    await assertCounts(0);
    assert.equal((await read()).lastMessageTime, null);
    await db.messages.restoreDeletedMessages({ accountId: 'counts', groupId: 'g' }, BOOTSTRAP_OWNER_ID);
    await assertCounts(3);
    await db.messages.deleteMessages('counts', 'g', BOOTSTRAP_OWNER_ID);
    await db.messages.purgeDeletedMessages({ accountId: 'counts', groupId: 'g' }, BOOTSTRAP_OWNER_ID);
    await assertCounts(0);
    const states: Awaited<ReturnType<typeof db.groups.listGroupRealtimeStates>> =
      await db.groups.listGroupRealtimeStates('counts');
    assert.equal(states[0]?.messageCount, 0);
  } finally {
    await db.close();
  }
});

test('renaming an account cascades its group count without counting messages twice', async () => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'before',
      profileDir: '/tmp/rename-count',
    });
    await db.groups.upsertGroup('before', 'g', 'counts');
    for (let i: number = 0; i < 3; i++)
      await db.messages.upsertMessage({
        accountId: 'before',
        groupId: 'g',
        messageId: String(i),
        content: 'rename',
        rawJson: {},
      });
    await db.accounts.renameAccount('before', 'after');
    const assertCounts = async (expected: number): Promise<void> => {
      assert.equal((await db.groups.listGroups('after', BOOTSTRAP_OWNER_ID))[0]?.messageCount, expected);
      assert.equal(
        (await db.accounts.listAccounts({ ownerUserId: BOOTSTRAP_OWNER_ID }))[0]?.messageCount,
        expected,
      );
      assert.equal((await db.messages.getAdminStats(BOOTSTRAP_OWNER_ID)).totalMessages, expected);
    };
    await assertCounts(3);
    await db.messages.deleteMessages('after', 'g', BOOTSTRAP_OWNER_ID);
    await assertCounts(0);
    await db.messages.restoreDeletedMessages({ accountId: 'after', groupId: 'g' }, BOOTSTRAP_OWNER_ID);
    await assertCounts(3);
  } finally {
    await db.close();
  }
});
