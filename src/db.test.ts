/**
 * Integration tests for ChatDatabase — run against a real in-memory SQLite database.
 *   npx tsx --test src/db.test.ts
 */
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ChatDatabase } from './db.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function makeDb(): Promise<ChatDatabase> {
  return ChatDatabase.open(':memory:');
}

async function seedAccount(db: ChatDatabase, accountId = 'acc1'): Promise<void> {
  await db.upsertAccount({ accountId, profileDir: '/tmp/test' });
}

async function seedGroup(db: ChatDatabase, accountId = 'acc1', groupId = 'g1', name = 'Group'): Promise<void> {
  await db.upsertGroup(accountId, groupId, name);
}

/**
 * Inserts `count` messages with IDs (i*100), times (i*1000), alternating senders Alice/Bob.
 */
async function seedMessages(db: ChatDatabase, accountId = 'acc1', groupId = 'g1', count = 5): Promise<void> {
  for (let i = 1; i <= count; i++) {
    await db.upsertMessage({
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

// ---------------------------------------------------------------------------
// listMessages
// ---------------------------------------------------------------------------

describe('listMessages', () => {
  test('returns all messages sorted ASC by time', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    const msgs = db.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 });
    assert.equal(msgs.length, 5);
    assert.equal(msgs[0].messageId, '100');
    assert.equal(msgs[4].messageId, '500');
    await db.close();
  });

  test('limit selects most-recent N then returns ASC', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    const msgs = db.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 3 });
    assert.equal(msgs.length, 3);
    assert.equal(msgs[0].messageId, '300'); // oldest of the 3 most-recent
    assert.equal(msgs[2].messageId, '500');
    await db.close();
  });

  test('excludes soft-deleted messages', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    db.deleteMessages('acc1', 'g1');
    assert.equal(db.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 }).length, 0);
    await db.close();
  });

  test('scopes to accountId + groupId', async () => {
    const db = await makeDb();
    await seedAccount(db);
    db.upsertGroup('acc1', 'g1', 'G1');
    db.upsertGroup('acc1', 'g2', 'G2');
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000, content: 'a', rawJson: {} });
    db.upsertMessage({ accountId: 'acc1', groupId: 'g2', messageId: '2', messageTime: 2000, content: 'b', rawJson: {} });
    assert.equal(db.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 }).length, 1);
    assert.equal(db.listMessages({ accountId: 'acc1', groupId: 'g2', limit: 10 }).length, 1);
    await db.close();
  });

  test('text search matches content', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    const msgs = db.listMessages({ accountId: 'acc1', groupId: 'g1', search: 'world 3', limit: 10 });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].messageId, '300');
    await db.close();
  });

  test('text search matches sender name', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    // Alice sends messages 200, 400
    const msgs = db.listMessages({ accountId: 'acc1', groupId: 'g1', search: 'Alice', limit: 10 });
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].messageId, '200');
    assert.equal(msgs[1].messageId, '400');
    await db.close();
  });

  test('from: prefix filters by sender name only', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    // Bob sends messages 100, 300, 500
    const msgs = db.listMessages({ accountId: 'acc1', groupId: 'g1', search: 'from:Bob', limit: 10 });
    assert.equal(msgs.length, 3);
    assert.deepEqual(msgs.map((m) => m.messageId), ['100', '300', '500']);
    await db.close();
  });

  test('search combined from: and text term', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    // from:Alice AND "world 4" → only message 400
    const msgs = db.listMessages({ accountId: 'acc1', groupId: 'g1', search: 'from:Alice world 4', limit: 10 });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].messageId, '400');
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// messageWindow
// ---------------------------------------------------------------------------

describe('messageWindow', () => {
  test('initial load returns most-recent N messages sorted ASC', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db); // ids 100–500
    const msgs = db.messageWindow({ accountId: 'acc1', groupId: 'g1', limit: 3 });
    assert.equal(msgs.length, 3);
    assert.equal(msgs[0].messageId, '300');
    assert.equal(msgs[2].messageId, '500');
    await db.close();
  });

  test('beforeMessageId returns older messages excluding cursor', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    const msgs = db.messageWindow({ accountId: 'acc1', groupId: 'g1', limit: 10, beforeMessageId: '300' });
    assert.deepEqual(msgs.map((m) => m.messageId), ['100', '200']);
    await db.close();
  });

  test('afterMessageId returns newer messages excluding cursor', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    const msgs = db.messageWindow({ accountId: 'acc1', groupId: 'g1', limit: 10, afterMessageId: '300' });
    assert.deepEqual(msgs.map((m) => m.messageId), ['400', '500']);
    await db.close();
  });

  test('returns empty when cursor message is not found', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    assert.equal(
      db.messageWindow({ accountId: 'acc1', groupId: 'g1', limit: 10, beforeMessageId: '9999' }).length,
      0,
    );
    await db.close();
  });

  test('excludes soft-deleted messages', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    db.deleteMessages('acc1', 'g1');
    assert.equal(db.messageWindow({ accountId: 'acc1', groupId: 'g1', limit: 10 }).length, 0);
    await db.close();
  });

  test('beforeMessageId respects limit', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db); // 100–500
    // before '500' → candidates are 100,200,300,400; limit 2 → most recent 2 = 300,400
    const msgs = db.messageWindow({ accountId: 'acc1', groupId: 'g1', limit: 2, beforeMessageId: '500' });
    assert.deepEqual(msgs.map((m) => m.messageId), ['300', '400']);
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// messageContext
// ---------------------------------------------------------------------------

describe('messageContext', () => {
  test('returns messages around target including target itself', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    const msgs = db.messageContext({ accountId: 'acc1', groupId: 'g1', messageId: '300', before: 2, after: 2 });
    assert.deepEqual(msgs.map((m) => m.messageId), ['100', '200', '300', '400', '500']);
    await db.close();
  });

  test('clamps at history edge — target is first message', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    const msgs = db.messageContext({ accountId: 'acc1', groupId: 'g1', messageId: '100', before: 5, after: 2 });
    assert.deepEqual(msgs.map((m) => m.messageId), ['100', '200', '300']);
    await db.close();
  });

  test('clamps at history edge — target is last message', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    const msgs = db.messageContext({ accountId: 'acc1', groupId: 'g1', messageId: '500', before: 2, after: 5 });
    assert.deepEqual(msgs.map((m) => m.messageId), ['300', '400', '500']);
    await db.close();
  });

  test('returns empty for unknown messageId', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    assert.equal(
      db.messageContext({ accountId: 'acc1', groupId: 'g1', messageId: '9999' }).length,
      0,
    );
    await db.close();
  });

  test('context window skips soft-deleted neighbours', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    // IDs 100–500 with unique ids so no upsert conflict
    await seedMessages(db, 'acc1', 'g1', 5);
    // Soft-delete 200, then insert a fresh message 201 nearby
    db.deleteMessages('acc1', 'g1');
    // Fresh inserts (new IDs — no conflict with deleted ones)
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '290', messageTime: 2900, content: 'prev', rawJson: {} });
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '300b', messageTime: 3001, content: 'target', rawJson: {} });
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '310', messageTime: 3100, content: 'next', rawJson: {} });
    const msgs = db.messageContext({ accountId: 'acc1', groupId: 'g1', messageId: '300b', before: 3, after: 3 });
    // Only non-deleted neighbours should appear
    assert.ok(msgs.every((m) => !['100', '200', '300', '400', '500'].includes(String(m.messageId))));
    assert.ok(msgs.some((m) => m.messageId === '290'));
    assert.ok(msgs.some((m) => m.messageId === '310'));
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// Soft delete
// ---------------------------------------------------------------------------

describe('deleteMessages (soft delete)', () => {
  test('returns count of flagged rows', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db, 'acc1', 'g1', 3);
    assert.equal(db.deleteMessages('acc1', 'g1'), 3);
    await db.close();
  });

  test('scopes deletion to specified group', async () => {
    const db = await makeDb();
    await seedAccount(db);
    db.upsertGroup('acc1', 'g1', 'G1');
    db.upsertGroup('acc1', 'g2', 'G2');
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1, content: 'a', rawJson: {} });
    db.upsertMessage({ accountId: 'acc1', groupId: 'g2', messageId: '2', messageTime: 2, content: 'b', rawJson: {} });
    db.deleteMessages('acc1', 'g1');
    assert.equal(db.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 }).length, 0);
    assert.equal(db.listMessages({ accountId: 'acc1', groupId: 'g2', limit: 10 }).length, 1);
    await db.close();
  });

  test('without groupId soft-deletes all messages for account', async () => {
    const db = await makeDb();
    await seedAccount(db);
    db.upsertGroup('acc1', 'g1', 'G1');
    db.upsertGroup('acc1', 'g2', 'G2');
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1, content: 'a', rawJson: {} });
    db.upsertMessage({ accountId: 'acc1', groupId: 'g2', messageId: '2', messageTime: 2, content: 'b', rawJson: {} });
    db.deleteMessages('acc1');
    assert.equal(db.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 }).length, 0);
    assert.equal(db.listMessages({ accountId: 'acc1', groupId: 'g2', limit: 10 }).length, 0);
    await db.close();
  });

  test('re-inserting a deleted message does not un-delete it (upsert preserves is_deleted)', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000, content: 'original', rawJson: {} });
    db.deleteMessages('acc1', 'g1');
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000, content: 'updated', rawJson: {} });
    assert.equal(db.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 }).length, 0);
    await db.close();
  });

  test('getAdminStats excludes soft-deleted from totalMessages', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db, 'acc1', 'g1', 4);
    assert.equal(db.getAdminStats().totalMessages, 4);
    db.deleteMessages('acc1', 'g1');
    assert.equal(db.getAdminStats().totalMessages, 0);
    await db.close();
  });

  test('returns 0 when called a second time (nothing left to delete)', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db, 'acc1', 'g1', 2);
    db.deleteMessages('acc1', 'g1');
    assert.equal(db.deleteMessages('acc1', 'g1'), 0);
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// History jobs
// ---------------------------------------------------------------------------

describe('history jobs', () => {
  test('enqueue → claim → complete lifecycle', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = db.enqueueHistoryJob('acc1', 'g1', 20);
    assert.equal(job.status, 'queued');

    const claimed = db.claimNextHistoryJob('acc1');
    assert.ok(claimed);
    assert.equal(claimed.id, job.id);
    assert.equal(claimed.status, 'running');

    const done = db.completeHistoryJob(job.id, { fetchedCount: 50, savedCount: 30, exhausted: false });
    assert.ok(done);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.fetchedCount, 50);
    assert.equal(done.savedCount, 30);
    assert.equal(done.exhausted, false);
    await db.close();
  });

  test('completeHistoryJob with error → status becomes failed', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = db.enqueueHistoryJob('acc1', 'g1', 20);
    db.claimNextHistoryJob('acc1');
    const done = db.completeHistoryJob(job.id, { fetchedCount: 0, savedCount: 0, exhausted: false, error: 'timeout' });
    assert.ok(done);
    assert.equal(done.status, 'failed');
    assert.equal(done.error, 'timeout');
    await db.close();
  });

  test('failHistoryJob marks job as failed with error message', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = db.enqueueHistoryJob('acc1', 'g1', 20);
    db.claimNextHistoryJob('acc1');
    const done = db.failHistoryJob(job.id, 'network error');
    assert.ok(done);
    assert.equal(done.status, 'failed');
    assert.equal(done.error, 'network error');
    await db.close();
  });

  test('completeHistoryJob sets exhausted flag', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = db.enqueueHistoryJob('acc1', 'g1', 20);
    db.claimNextHistoryJob('acc1');
    const done = db.completeHistoryJob(job.id, { fetchedCount: 5, savedCount: 5, exhausted: true });
    assert.ok(done);
    assert.equal(done.exhausted, true);
    await db.close();
  });

  test('enqueueHistoryJob returns existing active job to prevent duplicates', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const j1 = db.enqueueHistoryJob('acc1', 'g1', 20);
    const j2 = db.enqueueHistoryJob('acc1', 'g1', 20);
    assert.equal(j1.id, j2.id);
    await db.close();
  });

  test('claimNextHistoryJob returns undefined when queue is empty', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    assert.equal(db.claimNextHistoryJob('acc1'), undefined);
    await db.close();
  });

  test('getActiveHistoryJob finds queued and running jobs', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = db.enqueueHistoryJob('acc1', 'g1', 20);
    assert.ok(db.getActiveHistoryJob('acc1', 'g1'));

    db.claimNextHistoryJob('acc1');
    assert.ok(db.getActiveHistoryJob('acc1', 'g1')); // still active while running

    db.completeHistoryJob(job.id, { fetchedCount: 0, savedCount: 0, exhausted: true });
    assert.equal(db.getActiveHistoryJob('acc1', 'g1'), undefined); // gone after completion
    await db.close();
  });

  test('listRecentHistoryJobs filters by updatedAt', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    db.upsertGroup('acc1', 'g2', 'G2');
    const j1 = db.enqueueHistoryJob('acc1', 'g1', 20);
    const j2 = db.enqueueHistoryJob('acc1', 'g2', 20);
    // Both updatedAt = now (in seconds). sinceUpdatedAt = 0 returns all.
    const all = db.listRecentHistoryJobs(0);
    assert.ok(all.length >= 2);
    // sinceUpdatedAt far in the future returns none
    const none = db.listRecentHistoryJobs(Math.floor(Date.now() / 1000) + 9999);
    assert.equal(none.length, 0);
    void j1; void j2;
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// renameAccount
// ---------------------------------------------------------------------------

describe('renameAccount', () => {
  test('cascades rename to all related tables', async () => {
    const db = await makeDb();
    db.upsertAccount({ accountId: 'old', profileDir: '/tmp' });
    db.upsertGroup('old', 'g1', 'G1');
    db.upsertMessage({ accountId: 'old', groupId: 'g1', messageId: '1', messageTime: 1000, content: 'x', rawJson: {} });
    db.createSession('old', 'g1', '1', '1');

    db.renameAccount('old', 'new');

    assert.equal(db.listMessages({ accountId: 'old', groupId: 'g1', limit: 10 }).length, 0);
    assert.equal(db.listMessages({ accountId: 'new', groupId: 'g1', limit: 10 }).length, 1);
    assert.ok(db.getAccount('new'));
    assert.equal(db.getAccount('old'), undefined);
    const state = db.getState('new', 'g1');
    assert.equal(state.newestMid, '1');
    await db.close();
  });

  test('no-op when old === new', async () => {
    const db = await makeDb();
    db.upsertAccount({ accountId: 'acc', profileDir: '/tmp' });
    db.renameAccount('acc', 'acc');
    assert.ok(db.getAccount('acc'));
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// listGroups
// ---------------------------------------------------------------------------

describe('listGroups', () => {
  test('returns message count and time range', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    await seedMessages(db, 'acc1', 'g1', 3); // times 1000, 2000, 3000
    const groups = db.listGroups('acc1');
    assert.equal(groups.length, 1);
    assert.equal(Number(groups[0].messageCount), 3);
    assert.equal(Number(groups[0].firstMessageTime), 1000);
    assert.equal(Number(groups[0].lastMessageTime), 3000);
    await db.close();
  });

  test('messageCount excludes soft-deleted messages', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db, 'acc1', 'g1', 3);
    db.deleteMessages('acc1', 'g1');
    assert.equal(Number(db.listGroups('acc1')[0].messageCount), 0);
    await db.close();
  });

  test('includes crawl state fields when present', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    db.createSession('acc1', 'g1', '500', '100');
    const g = db.listGroups('acc1')[0];
    assert.equal(g.newestMid, '500');
    assert.equal(g.oldestMid, '100');
    await db.close();
  });

  test('without accountId returns all accounts\' groups', () => {
    const db = await makeDb();
    db.upsertAccount({ accountId: 'a1', profileDir: '/tmp/a' });
    db.upsertAccount({ accountId: 'a2', profileDir: '/tmp/b' });
    db.upsertGroup('a1', 'g1', 'G1');
    db.upsertGroup('a2', 'g2', 'G2');
    assert.equal(db.listGroups().length, 2);
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// listGroupRealtimeStates
// ---------------------------------------------------------------------------

describe('listGroupRealtimeStates', () => {
  test('returns newestMessageId and messageCount', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    await seedMessages(db, 'acc1', 'g1', 5); // newest time=5000, id='500'
    const states = db.listGroupRealtimeStates('acc1');
    assert.equal(states.length, 1);
    assert.equal(states[0].newestMessageId, '500');
    assert.equal(states[0].messageCount, 5);
    await db.close();
  });

  test('newestMessageId excludes soft-deleted messages', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    await seedMessages(db, 'acc1', 'g1', 3); // ids 100,200,300
    db.deleteMessages('acc1', 'g1');
    // Insert a fresh non-deleted message
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '50', messageTime: 500, content: 'new', rawJson: {} });
    const states = db.listGroupRealtimeStates('acc1');
    assert.equal(states[0].newestMessageId, '50');
    assert.equal(states[0].messageCount, 1);
    await db.close();
  });

  test('returns undefined newestMessageId when group is empty', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const states = db.listGroupRealtimeStates('acc1');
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
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000, content: 'before', rawJson: {} });
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '2', messageTime: 2000, content: 'target-a', rawJson: {} });
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '3', messageTime: 3000, content: 'target-b', rawJson: {} });

    assert.equal(db.findFirstMessageInRange('acc1', 'g1', 1500, 3500), '2');
    await db.close();
  });

  test('skips soft-deleted messages in the range', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000, content: 'before', rawJson: {} });
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '2', messageTime: 2000, content: 'deleted', rawJson: {} });
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '3', messageTime: 3000, content: 'live', rawJson: {} });
    db.deleteMessages('acc1', 'g1');
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '4', messageTime: 3000, content: 'replacement', rawJson: {} });

    assert.equal(db.findFirstMessageInRange('acc1', 'g1', 1500, 3500), '4');
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// pruneNonGroupConversations
// ---------------------------------------------------------------------------

describe('pruneNonGroupConversations', () => {
  test('deletes untracked groups that have no non-deleted messages', async () => {
    const db = await makeDb();
    await seedAccount(db);
    db.upsertGroup('acc1', 'g1', 'G1');
    db.setGroupTracked('acc1', 'g1', false);
    assert.equal(db.pruneNonGroupConversations('acc1'), 1);
    assert.equal(db.listGroups('acc1').length, 0);
    await db.close();
  });

  test('keeps untracked groups that have live messages', async () => {
    const db = await makeDb();
    await seedAccount(db);
    db.upsertGroup('acc1', 'g1', 'G1');
    db.setGroupTracked('acc1', 'g1', false);
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1, content: 'x', rawJson: {} });
    assert.equal(db.pruneNonGroupConversations('acc1'), 0);
    await db.close();
  });

  test('prunes untracked group after all its messages are soft-deleted', async () => {
    const db = await makeDb();
    await seedAccount(db);
    db.upsertGroup('acc1', 'g1', 'G1');
    db.setGroupTracked('acc1', 'g1', false);
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1, content: 'x', rawJson: {} });
    db.deleteMessages('acc1', 'g1');
    assert.equal(db.pruneNonGroupConversations('acc1'), 1);
    await db.close();
  });

  test('keeps tracked groups regardless of message count', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); // tracked=true by default, no messages
    assert.equal(db.pruneNonGroupConversations('acc1'), 0);
    assert.equal(db.listGroups('acc1').length, 1);
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// Message assets loaded via hydrateMessageRows
// ---------------------------------------------------------------------------

describe('message assets', () => {
  test('assets are attached to the correct message', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000, content: 'pic', rawJson: {} });
    db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '2', messageTime: 2000, content: 'text', rawJson: {} });
    db.upsertAsset({ accountId: 'acc1', groupId: 'g1', messageId: '1', assetType: 'image', assetKey: 'img1.jpg', url: 'https://cdn/img1.jpg' });

    const msgs = db.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 });
    const msg1 = msgs.find((m) => m.messageId === '1');
    const msg2 = msgs.find((m) => m.messageId === '2');
    assert.ok(msg1);
    assert.ok(msg2);
    assert.equal((msg1.assets as unknown[]).length, 1);
    assert.equal((msg2.assets as unknown[]).length, 0);
    await db.close();
  });

  test('assets span chunk boundary (>150 messages)', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    for (let i = 1; i <= 160; i++) {
      db.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: String(i), messageTime: i * 1000, content: `m${i}`, rawJson: {} });
    }
    // Attach asset to message at chunk boundary
    db.upsertAsset({ accountId: 'acc1', groupId: 'g1', messageId: '151', assetType: 'image', assetKey: 'x.jpg', url: 'https://cdn/x.jpg' });
    const msgs = db.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 160 });
    const msg151 = msgs.find((m) => m.messageId === '151');
    assert.ok(msg151);
    assert.equal((msg151.assets as unknown[]).length, 1);
    await db.close();
  });
});
