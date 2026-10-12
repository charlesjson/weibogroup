import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestDatabase } from './testing.js';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';

test('covering sender indexes retain exact long nickname and UID matching without rejecting ingestion', async () => {
  const db = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({ ownerUserId: BOOTSTRAP_OWNER_ID, accountId: 'long', profileDir: '/tmp/long' });
    await db.groups.upsertGroup('long', 'g', 'Long senders');
    const uid = 'u'.repeat(2580) + '-uid-target';
    const name = 'n'.repeat(1800) + '-name-target';
    await db.messages.upsertUser({ accountId: 'long', uid, screenName: name, rawJson: {} });
    const ids = ['1'.repeat(70), '2'.repeat(70)];
    for (const [index, messageId] of ids.entries()) await db.messages.upsertMessage({ accountId: 'long', groupId: 'g',
      messageId, messageTime: index + 1, senderUid: uid, senderName: index ? name : undefined, content: 'alpha', rawJson: {} });
    for (const search of ['from:uid-target', 'from:name-target', 'name-target', 'uid-target',
      'from:name-target AND NOT beta', 'from:uid-target OR missing']) {
      const first = await db.messages.listMessagesPage({ ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'long', groupId: 'g', search, limit: 1 });
      assert.equal(first.messages[0]?.messageId, ids[1], search);
      const next = await db.messages.listMessagesPage({ ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'long', groupId: 'g', search, limit: 1, cursor: first.nextCursor });
      assert.equal(next.messages[0]?.messageId, ids[0], search);
      assert.equal(next.nextCursor, undefined);
    }
  } finally { await db.close(); }
});
