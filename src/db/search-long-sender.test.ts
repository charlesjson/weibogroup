import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestDatabase } from './testing.js';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';

test('covering sender indexes retain exact long nickname and UID matching without rejecting ingestion', async () => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'long',
      profileDir: '/tmp/long',
    });
    await db.groups.upsertGroup('long', 'g', 'Long senders');
    const uid: string = 'u'.repeat(2580) + '-uid-target';
    const name: string = 'n'.repeat(1800) + '-name-target';
    await db.messages.upsertUser({ accountId: 'long', uid, screenName: name, rawJson: {} });
    const ids: string[] = ['1'.repeat(70), '2'.repeat(70)];
    for (const [index, messageId] of ids.entries())
      await db.messages.upsertMessage({
        accountId: 'long',
        groupId: 'g',
        messageId,
        messageTime: index + 1,
        senderUid: uid,
        senderName: index ? name : undefined,
        content: 'alpha',
        rawJson: {},
      });
    for (const search of [
      'from:uid-target',
      'from:name-target',
      'name-target',
      'uid-target',
      'from:name-target AND NOT beta',
      'from:uid-target OR missing',
    ]) {
      const first: Awaited<ReturnType<typeof db.messages.listMessagesPage>> =
        await db.messages.listMessagesPage({
          ownerUserId: BOOTSTRAP_OWNER_ID,
          accountId: 'long',
          groupId: 'g',
          search,
          limit: 1,
        });
      assert.equal(first.messages[0]?.messageId, ids[1], search);
      const next: Awaited<ReturnType<typeof db.messages.listMessagesPage>> =
        await db.messages.listMessagesPage({
          ownerUserId: BOOTSTRAP_OWNER_ID,
          accountId: 'long',
          groupId: 'g',
          search,
          limit: 1,
          cursor: first.nextCursor,
        });
      assert.equal(next.messages[0]?.messageId, ids[0], search);
      assert.equal(next.nextCursor, undefined);
    }
  } finally {
    await db.close();
  }
});

test('indexed sender literals preserve wildcard escaping, punctuation, Unicode and case', async () => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'literal',
      profileDir: '/tmp/literal-sender',
    });
    await db.groups.upsertGroup('literal', 'g', 'Literal senders');
    for (const [messageId, name] of [
      ['1', 'API%_\\用户😊'],
      ['2', 'APIxx用户😊'],
      ['3', 'api%_\\用户😊'],
    ] as const) {
      await db.messages.upsertMessage({
        accountId: 'literal',
        groupId: 'g',
        messageId,
        messageTime: 1,
        senderUid: 'sender-' + messageId,
        senderName: name,
        content: 'unrelated',
        rawJson: {},
      });
    }
    for (const [term, expected] of [
      ['API%_', ['1']],
      ['API%_\\', ['1']],
      ['api%_', ['3']],
      ['%_', ['3', '1']],
      ['用户😊', ['3', '2', '1']],
    ] as const) {
      for (const prefix of ['', 'from:']) {
        const page: Awaited<ReturnType<typeof db.messages.listMessagesPage>> =
          await db.messages.listMessagesPage({
            accountId: 'literal',
            groupId: 'g',
            ownerUserId: BOOTSTRAP_OWNER_ID,
            search: prefix + term,
            limit: 10,
          });
        assert.deepEqual(
          page.messages.map((m) => m.messageId),
          expected,
          prefix + term,
        );
      }
    }
  } finally {
    await db.close();
  }
});
