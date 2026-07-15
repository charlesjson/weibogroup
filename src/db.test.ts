/**
 * Integration tests for ChatDatabase — run against an in-memory PostgreSQL-compatible database.
 *   npx tsx --test src/db.test.ts
 */
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ChatDatabase } from './db/index.js';
import { createTestDatabase } from './db/testing.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function makeDb(): Promise<ChatDatabase> {
  return createTestDatabase();
}

async function seedAccount(db: ChatDatabase, accountId = 'acc1'): Promise<void> {
  await db.accounts.upsertAccount({ accountId, profileDir: '/tmp/test' });
}

async function seedGroup(db: ChatDatabase, accountId = 'acc1', groupId = 'g1', name = 'Group'): Promise<void> {
  await db.groups.upsertGroup(accountId, groupId, name);
}

/**
 * Inserts `count` messages with IDs (i*100), times (i*1000), alternating senders Alice/Bob.
 */
async function seedMessages(db: ChatDatabase, accountId = 'acc1', groupId = 'g1', count = 5): Promise<void> {
  for (let i = 1; i <= count; i++) {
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

// ---------------------------------------------------------------------------
// listMessages
// ---------------------------------------------------------------------------

describe('listMessages', () => {
  test('returns all messages sorted ASC by time', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    const msgs = await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 });
    assert.equal(msgs.length, 5);
    assert.equal(msgs[0].messageId, '100');
    assert.equal(msgs[4].messageId, '500');
    await db.close();
  });

  test('limit selects most-recent N then returns ASC', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    const msgs = await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 3 });
    assert.equal(msgs.length, 3);
    assert.equal(msgs[0].messageId, '300'); // oldest of the 3 most-recent
    assert.equal(msgs[2].messageId, '500');
    await db.close();
  });

  test('excludes soft-deleted messages', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    await db.messages.deleteMessages('acc1', 'g1');
    assert.equal((await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 })).length, 0);
    await db.close();
  });

  test('scopes to accountId + groupId', async () => {
    const db = await makeDb();
    await seedAccount(db);
    await db.groups.upsertGroup('acc1', 'g1', 'G1');
    await db.groups.upsertGroup('acc1', 'g2', 'G2');
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000, content: 'a', rawJson: {} });
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g2', messageId: '2', messageTime: 2000, content: 'b', rawJson: {} });
    assert.equal((await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 })).length, 1);
    assert.equal((await db.messages.listMessages({ accountId: 'acc1', groupId: 'g2', limit: 10 })).length, 1);
    await db.close();
  });

  test('text search matches content', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    const msgs = await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', search: 'world 3', limit: 10 });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].messageId, '300');
    await db.close();
  });

  test('text search matches sender name', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    // Alice sends messages 200, 400
    const msgs = await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', search: 'Alice', limit: 10 });
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].messageId, '200');
    assert.equal(msgs[1].messageId, '400');
    await db.close();
  });

  test('from: prefix filters by sender name only', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    // Bob sends messages 100, 300, 500
    const msgs = await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', search: 'from:Bob', limit: 10 });
    assert.equal(msgs.length, 3);
    assert.deepEqual(msgs.map((m) => m.messageId), ['100', '300', '500']);
    await db.close();
  });

  test('search combined from: and text term', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    // from:Alice AND "world 4" → only message 400
    const msgs = await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', search: 'from:Alice world 4', limit: 10 });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].messageId, '400');
    await db.close();
  });

  test('preserves original content when Weibo rewrites a message into a recall placeholder', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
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
      rawJson: { content: '你撤回了一条消息', template: '你撤回了一条消息', type: 344, sub_type: 101, recall_status: 0 },
    });

    const msgs = await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].content, '[doge][doge]');
    assert.equal(msgs[0].isRecalled, 1);
    await db.close();
  });

  test('isRecalled flag survives a subsequent re-poll of the same message slot', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    // 1. Insert original message
    await db.messages.upsertMessage({
      accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000,
      content: '[doge][doge]', messageType: 1, mediaType: 0,
      rawJson: { content: '[doge][doge]', type: 1 },
    });
    // 2. Recall placeholder arrives → isRecalled = 1
    await db.messages.upsertMessage({
      accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000,
      content: '你撤回了一条消息', messageType: 344, subType: 101, recallStatus: 0, mediaType: 0,
      rawJson: { content: '你撤回了一条消息', type: 344, sub_type: 101, recall_status: 0 },
    });
    // 3. Same message slot re-delivered by a later poll (different rawJson to trigger setWhere)
    await db.messages.upsertMessage({
      accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000,
      content: '[doge][doge]', messageType: 1, mediaType: 0,
      rawJson: { content: '[doge][doge]', type: 1, repoll: true },
    });
    const msgs = await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].isRecalled, 1, 'isRecalled must not be cleared by a re-poll');
    assert.equal(msgs[0].content, '[doge][doge]');
    await db.close();
  });

  test('original subType is preserved when a recall placeholder arrives', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    // Original message with a meaningful subType (e.g. 2)
    await db.messages.upsertMessage({
      accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000,
      content: 'hello', messageType: 1, subType: 2, mediaType: 0,
      rawJson: { content: 'hello', type: 1, sub_type: 2 },
    });
    // Recall placeholder arrives
    await db.messages.upsertMessage({
      accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000,
      content: '你撤回了一条消息', messageType: 344, subType: 101, recallStatus: 0, mediaType: 0,
      rawJson: { content: '你撤回了一条消息', type: 344, sub_type: 101, recall_status: 0 },
    });
    const msgs = await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 });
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
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db); // ids 100–500
    const msgs = await db.messages.messageWindow({ accountId: 'acc1', groupId: 'g1', limit: 3 });
    assert.equal(msgs.length, 3);
    assert.equal(msgs[0].messageId, '300');
    assert.equal(msgs[2].messageId, '500');
    await db.close();
  });

  test('beforeMessageId returns older messages excluding cursor', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    const msgs = await db.messages.messageWindow({ accountId: 'acc1', groupId: 'g1', limit: 10, beforeMessageId: '300' });
    assert.deepEqual(msgs.map((m) => m.messageId), ['100', '200']);
    await db.close();
  });

  test('afterMessageId returns newer messages excluding cursor', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    const msgs = await db.messages.messageWindow({ accountId: 'acc1', groupId: 'g1', limit: 10, afterMessageId: '300' });
    assert.deepEqual(msgs.map((m) => m.messageId), ['400', '500']);
    await db.close();
  });

  test('returns empty when cursor message is not found', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    assert.equal(
      (await db.messages.messageWindow({ accountId: 'acc1', groupId: 'g1', limit: 10, beforeMessageId: '9999' })).length,
      0,
    );
    await db.close();
  });

  test('excludes soft-deleted messages', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    await db.messages.deleteMessages('acc1', 'g1');
    assert.equal((await db.messages.messageWindow({ accountId: 'acc1', groupId: 'g1', limit: 10 })).length, 0);
    await db.close();
  });

  test('beforeMessageId respects limit', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db); // 100–500
    // before '500' → candidates are 100,200,300,400; limit 2 → most recent 2 = 300,400
    const msgs = await db.messages.messageWindow({ accountId: 'acc1', groupId: 'g1', limit: 2, beforeMessageId: '500' });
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
    const msgs = await db.messages.messageContext({ accountId: 'acc1', groupId: 'g1', messageId: '300', before: 2, after: 2 });
    assert.deepEqual(msgs.map((m) => m.messageId), ['100', '200', '300', '400', '500']);
    await db.close();
  });

  test('clamps at history edge — target is first message', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    const msgs = await db.messages.messageContext({ accountId: 'acc1', groupId: 'g1', messageId: '100', before: 5, after: 2 });
    assert.deepEqual(msgs.map((m) => m.messageId), ['100', '200', '300']);
    await db.close();
  });

  test('clamps at history edge — target is last message', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    const msgs = await db.messages.messageContext({ accountId: 'acc1', groupId: 'g1', messageId: '500', before: 2, after: 5 });
    assert.deepEqual(msgs.map((m) => m.messageId), ['300', '400', '500']);
    await db.close();
  });

  test('returns empty for unknown messageId', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db);
    assert.equal(
      (await db.messages.messageContext({ accountId: 'acc1', groupId: 'g1', messageId: '9999' })).length,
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
    await db.messages.deleteMessages('acc1', 'g1');
    // Fresh inserts (new IDs — no conflict with deleted ones)
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '290', messageTime: 2900, content: 'prev', rawJson: {} });
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '300b', messageTime: 3001, content: 'target', rawJson: {} });
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '310', messageTime: 3100, content: 'next', rawJson: {} });
    const msgs = await db.messages.messageContext({ accountId: 'acc1', groupId: 'g1', messageId: '300b', before: 3, after: 3 });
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
    assert.equal(await db.messages.deleteMessages('acc1', 'g1'), 3);
    await db.close();
  });

  test('scopes deletion to specified group', async () => {
    const db = await makeDb();
    await seedAccount(db);
    await db.groups.upsertGroup('acc1', 'g1', 'G1');
    await db.groups.upsertGroup('acc1', 'g2', 'G2');
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1, content: 'a', rawJson: {} });
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g2', messageId: '2', messageTime: 2, content: 'b', rawJson: {} });
    await db.messages.deleteMessages('acc1', 'g1');
    assert.equal((await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 })).length, 0);
    assert.equal((await db.messages.listMessages({ accountId: 'acc1', groupId: 'g2', limit: 10 })).length, 1);
    await db.close();
  });

  test('without groupId soft-deletes all messages for account', async () => {
    const db = await makeDb();
    await seedAccount(db);
    await db.groups.upsertGroup('acc1', 'g1', 'G1');
    await db.groups.upsertGroup('acc1', 'g2', 'G2');
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1, content: 'a', rawJson: {} });
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g2', messageId: '2', messageTime: 2, content: 'b', rawJson: {} });
    await db.messages.deleteMessages('acc1');
    assert.equal((await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 })).length, 0);
    assert.equal((await db.messages.listMessages({ accountId: 'acc1', groupId: 'g2', limit: 10 })).length, 0);
    await db.close();
  });

  test('re-inserting a deleted message does not un-delete it (upsert preserves is_deleted)', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000, content: 'original', rawJson: {} });
    await db.messages.deleteMessages('acc1', 'g1');
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000, content: 'updated', rawJson: {} });
    assert.equal((await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 })).length, 0);
    await db.close();
  });

  test('getAdminStats excludes soft-deleted from totalMessages', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db, 'acc1', 'g1', 4);
    assert.equal((await db.messages.getAdminStats()).totalMessages, 4);
    await db.messages.deleteMessages('acc1', 'g1');
    assert.equal((await db.messages.getAdminStats()).totalMessages, 0);
    await db.close();
  });

  test('returns 0 when called a second time (nothing left to delete)', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db, 'acc1', 'g1', 2);
    await db.messages.deleteMessages('acc1', 'g1');
    assert.equal(await db.messages.deleteMessages('acc1', 'g1'), 0);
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
    const job = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    assert.equal(job.status, 'queued');

    const claimed = await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(claimed);
    assert.equal(claimed.id, job.id);
    assert.equal(claimed.status, 'running');

    const done = await db.groups.completeHistoryJob(job.id, { fetchedCount: 50, savedCount: 30, exhausted: false });
    assert.ok(done);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.fetchedCount, 50);
    assert.equal(done.savedCount, 30);
    assert.equal(done.exhausted, false);
    await db.close();
  });

  test('updateHistoryJobProgress persists live counts without completing the job', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    await db.groups.claimDueHistoryJob('acc1', 'w1');

    await db.groups.updateHistoryJobProgress(job.id, {
      fetchedCount: 40,
      savedCount: 25,
      cursorMid: '300',
    });

    const updated = await db.groups.getHistoryJob(job.id);
    assert.equal(updated?.status, 'running');
    assert.equal(updated?.fetchedCount, 40);
    assert.equal(updated?.savedCount, 25);
    assert.equal(updated?.cursorMid, '300');
    assert.equal(updated?.finishedAt, undefined);
    await db.close();
  });

  test('completeHistoryJob with error → status becomes failed', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    await db.groups.claimDueHistoryJob('acc1', 'w1');
    const done = await db.groups.completeHistoryJob(job.id, { fetchedCount: 0, savedCount: 0, exhausted: false, error: 'timeout' });
    assert.ok(done);
    assert.equal(done.status, 'failed');
    assert.equal(done.error, 'timeout');
    await db.close();
  });

  test('failHistoryJob marks job as failed with error message', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    await db.groups.claimDueHistoryJob('acc1', 'w1');
    const done = await db.groups.failHistoryJob(job.id, 'network error');
    assert.ok(done);
    assert.equal(done.status, 'failed');
    assert.equal(done.error, 'network error');
    await db.close();
  });

  test('completeHistoryJob sets exhausted flag', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    await db.groups.claimDueHistoryJob('acc1', 'w1');
    const done = await db.groups.completeHistoryJob(job.id, { fetchedCount: 5, savedCount: 5, exhausted: true });
    assert.ok(done);
    assert.equal(done.exhausted, true);
    await db.close();
  });

  test('enqueueHistoryJob returns existing active job to prevent duplicates', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const j1 = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    const j2 = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    assert.equal(j1.id, j2.id);
    await db.close();
  });

  test('enqueueHistoryJob is not deduped by an active profile sync job', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const profileSync = await db.groups.enqueueProfileSyncJob('acc1', 'g1');

    const manual = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);

    assert.notEqual(manual.id, profileSync.id);
    assert.equal(manual.jobKind, 'manual');
    await db.close();
  });

  test('claimNextHistoryJob returns undefined when queue is empty', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    assert.equal(await db.groups.claimDueHistoryJob('acc1', 'w1'), undefined);
    await db.close();
  });

  test('getActiveHistoryJob finds queued and running jobs', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    assert.ok(await db.groups.getActiveHistoryJob('acc1', 'g1'));

    await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.ok(await db.groups.getActiveHistoryJob('acc1', 'g1')); // still active while running

    await db.groups.completeHistoryJob(job.id, { fetchedCount: 0, savedCount: 0, exhausted: true });
    assert.equal(await db.groups.getActiveHistoryJob('acc1', 'g1'), undefined); // gone after completion
    await db.close();
  });

  test('listRecentHistoryJobs filters by updatedAt', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    await db.groups.upsertGroup('acc1', 'g2', 'G2');
    const j1 = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    const j2 = await db.groups.enqueueHistoryJob('acc1', 'g2', 20);
    // Both updatedAt = now (in seconds). sinceUpdatedAt = 0 returns all.
    const all = await db.groups.listRecentHistoryJobs(0);
    assert.ok(all.length >= 2);
    // sinceUpdatedAt far in the future returns none
    const none = await db.groups.listRecentHistoryJobs(Math.floor(Date.now() / 1000) + 9999);
    assert.equal(none.length, 0);
    void j1; void j2;
    await db.close();
  });

  test('enqueueBackfillJob creates an unbounded backfill job', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueBackfillJob('acc1', 'g1', {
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
    const again = await db.groups.enqueueBackfillJob('acc1', 'g1');
    assert.equal(again.id, job.id);
    await db.close();
  });

  test('enqueueBackfillJob is not deduped by an active profile sync job', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const profileSync = await db.groups.enqueueProfileSyncJob('acc1', 'g1');

    const backfill = await db.groups.enqueueBackfillJob('acc1', 'g1');

    assert.notEqual(backfill.id, profileSync.id);
    assert.equal(backfill.jobKind, 'backfill');
    await db.close();
  });

  test('requestCancelHistoryJob cancels a queued job immediately', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueBackfillJob('acc1', 'g1');
    const canceled = await db.groups.requestCancelHistoryJob(job.id);
    assert.equal(canceled?.status, 'canceled');
    // A canceled queued job is not claimable.
    assert.equal(await db.groups.claimDueHistoryJob('acc1', 'w1'), undefined);
    await db.close();
  });

  test('requestCancelHistoryJob flips a running job to canceling, then markHistoryJobCanceled seals it', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueBackfillJob('acc1', 'g1');
    await db.groups.claimDueHistoryJob('acc1', 'w1');
    const asking = await db.groups.requestCancelHistoryJob(job.id);
    assert.equal(asking?.status, 'canceling');
    assert.equal(await db.groups.getHistoryJobStatus(job.id), 'canceling');

    const sealed = await db.groups.markHistoryJobCanceled(job.id, { fetchedCount: 40, savedCount: 25, cursorMid: '123' });
    assert.equal(sealed?.status, 'canceled');
    assert.equal(sealed?.fetchedCount, 40);
    assert.equal(sealed?.savedCount, 25);
    await db.close();
  });

  test('requestCancelHistoryJob cancels unleased running jobs immediately', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueBackfillJob('acc1', 'g1');
    await db.groups.claimDueHistoryJob('acc1', 'w1');
    const future = Math.floor(Date.now() / 1000) + 3600;
    await db.groups.releaseHistoryJob(job.id, 'w1', { nextRunAt: future, fetchedCount: 20, savedCount: 10 });

    const canceled = await db.groups.requestCancelHistoryJob(job.id);
    assert.equal(canceled?.status, 'canceled');
    assert.equal(canceled?.completionReason, 'operator');
    assert.equal(canceled?.fetchedCount, 20);
    assert.equal(canceled?.savedCount, 10);
    assert.equal(await db.groups.claimDueHistoryJob('acc1', 'w2'), undefined);
    await db.close();
  });

  test('requestCancelHistoryJob seals unleased canceling jobs immediately', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueBackfillJob('acc1', 'g1');
    await db.groups.claimDueHistoryJob('acc1', 'w1');
    await db.groups.requestCancelHistoryJob(job.id);
    await db.groups.releaseHistoryJob(job.id, 'w1', { nextRunAt: Math.floor(Date.now() / 1000) + 3600 });

    const canceled = await db.groups.requestCancelHistoryJob(job.id);
    assert.equal(canceled?.status, 'canceled');
    assert.equal(canceled?.completionReason, 'operator');
    await db.close();
  });

  test('leases: a claimed job is invisible to other workers until released', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueBackfillJob('acc1', 'g1');
    const claimed = await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.equal(claimed?.id, job.id);
    assert.equal(claimed?.status, 'running');

    // Another worker cannot claim while the lease is held…
    assert.equal(await db.groups.claimDueHistoryJob('acc1', 'w2'), undefined);
    // …but the owner may re-claim its own lease (restart within the TTL).
    const reclaimed = await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.equal(reclaimed?.id, job.id);

    // After a release with nextRunAt in the past, any worker resumes the job
    // from its persisted cursor, preserving the original startedAt.
    await db.groups.releaseHistoryJob(job.id, 'w1', { nextRunAt: 0, attempts: 0 });
    const resumed = await db.groups.claimDueHistoryJob('acc1', 'w2');
    assert.equal(resumed?.id, job.id);
    assert.equal(resumed?.status, 'running');
    assert.equal(resumed?.startedAt, claimed?.startedAt);
    await db.close();
  });

  test('releaseHistoryJob persists progress and defers the next claim via nextRunAt', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueBackfillJob('acc1', 'g1');
    await db.groups.claimDueHistoryJob('acc1', 'w1');

    const future = Math.floor(Date.now() / 1000) + 3600;
    const released = await db.groups.releaseHistoryJob(job.id, 'w1', {
      nextRunAt: future, fetchedCount: 40, savedCount: 25, pagesDone: 2, attempts: 0, cursorMid: '123',
    });
    assert.equal(released, true);

    const row = await db.groups.getHistoryJob(job.id);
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
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueBackfillJob('acc1', 'g1');
    await db.groups.claimDueHistoryJob('acc1', 'w1');
    const skewedFuture = await db.groups.currentEpoch() + 8 * 60 * 60;
    await db.groups.releaseHistoryJob(job.id, 'w1', { nextRunAt: skewedFuture });

    const reclaimed = await db.groups.claimDueHistoryJob('acc1', 'w2');

    assert.equal(reclaimed?.id, job.id);
    assert.equal(reclaimed?.leaseOwner, 'w2');
    assert.ok(reclaimed?.leaseExpiresAt && reclaimed.leaseExpiresAt < skewedFuture);
    await db.close();
  });

  test('claimDueHistoryJob reclaims queued jobs with suspicious future nextRunAt', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const skewedFuture = await db.groups.currentEpoch() + 8 * 60 * 60;
    const job = await db.groups.enqueueProfileSyncJob('acc1', 'g1', {
      intervalSeconds: 3600,
      nextRunAt: skewedFuture,
    });

    const reclaimed = await db.groups.claimDueHistoryJob('acc1', 'w1');

    assert.equal(reclaimed?.id, job.id);
    assert.equal(reclaimed?.status, 'running');
    assert.equal(reclaimed?.leaseOwner, 'w1');
    await db.close();
  });

  test('claimDueHistoryJob honors a larger future reclaim grace', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueCatchupJob({
      accountId: 'acc1',
      groupId: 'g1',
      cursorMid: '300',
      targetMid: '200',
      sessionId: (await db.groups.createSession('acc1', 'g1', '400', '300')).id,
      requestCount: 20,
    });
    await db.groups.claimDueHistoryJob('acc1', 'w1');
    const future = await db.groups.currentEpoch() + 2 * 60 * 60;
    await db.groups.releaseHistoryJob(job.id, 'w1', { nextRunAt: future });

    assert.equal(await db.groups.claimDueHistoryJob('acc1', 'w2', 120, 3 * 60 * 60), undefined);
    await db.close();
  });

  test('claimDueHistoryJob reclaims expired-lease running jobs with suspicious future nextRunAt', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const skewedFuture = await db.groups.currentEpoch() + 8 * 60 * 60;
    const job = await db.groups.enqueueProfileSyncJob('acc1', 'g1', {
      intervalSeconds: 3600,
      nextRunAt: skewedFuture,
    });
    // Claim with a 1s lease and let it lapse: the 2026-07-15 clock-rollback
    // shape — running, lease expired but still owned, nextRunAt hours ahead.
    const claimed = await db.groups.claimDueHistoryJob('acc1', 'w1', 1);
    assert.equal(claimed?.id, job.id);
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    const reclaimed = await db.groups.claimDueHistoryJob('acc1', 'w2');
    assert.equal(reclaimed?.id, job.id);
    assert.equal(reclaimed?.leaseOwner, 'w2');
    await db.close();
  });

  test('reconcileClockSkewedHistoryJobs repairs rows stamped under a wrong host clock', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueBackfillJob('acc1', 'g1');
    await db.groups.claimDueHistoryJob('acc1', 'w1');

    // Simulate the −8h NTP step by reconciling with "now" eight hours before
    // the rows were written: from the corrected clock every stamp is future.
    const rollbackNow = await db.groups.currentEpoch() - 8 * 60 * 60;
    const repaired = await db.groups.reconcileClockSkewedHistoryJobs('acc1', rollbackNow);

    assert.equal(repaired.length, 1);
    assert.equal(repaired[0].id, job.id);
    assert.ok(repaired[0].createdAt <= rollbackNow);
    assert.ok((repaired[0].startedAt ?? 0) <= rollbackNow);
    assert.ok(repaired[0].nextRunAt <= rollbackNow);
    assert.equal(repaired[0].leaseOwner, undefined); // far-future lease cleared
    // Due immediately under the corrected clock, so another worker resumes it.
    const resumed = await db.groups.claimDueHistoryJob('acc1', 'w2');
    assert.equal(resumed?.id, job.id);
    await db.close();
  });

  test('reconcileClockSkewedHistoryJobs leaves legitimate future schedules untouched', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const now = await db.groups.currentEpoch();
    const job = await db.groups.enqueueProfileSyncJob('acc1', 'g1', {
      intervalSeconds: 86_400,
      nextRunAt: now + 86_400,
    });

    const repaired = await db.groups.reconcileClockSkewedHistoryJobs('acc1');

    assert.equal(repaired.length, 0);
    assert.equal((await db.groups.getHistoryJob(job.id))?.nextRunAt, now + 86_400);
    await db.close();
  });

  test('reconcileClockSkewedHistoryJobs clamps schedules beyond the legitimate horizon', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const now = await db.groups.currentEpoch();
    await db.groups.enqueueProfileSyncJob('acc1', 'g1', {
      intervalSeconds: 3600,
      nextRunAt: now + 8 * 60 * 60,
    });

    const repaired = await db.groups.reconcileClockSkewedHistoryJobs('acc1');

    assert.equal(repaired.length, 1);
    assert.ok(repaired[0].nextRunAt <= now + 5);
    await db.close();
  });

  test('releaseHistoryJob is owner-checked (a stale worker cannot clobber a reclaimed job)', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueBackfillJob('acc1', 'g1');
    await db.groups.claimDueHistoryJob('acc1', 'w1');
    assert.equal(await db.groups.releaseHistoryJob(job.id, 'w2', { nextRunAt: 0 }), false);
    assert.equal((await db.groups.getHistoryJob(job.id))?.leaseOwner, 'w1');
    await db.close();
  });

  test('canceling jobs are claimed with top priority so operator stops seal promptly', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    await db.groups.upsertGroup('acc1', 'g2', 'G2');
    const paced = await db.groups.enqueueBackfillJob('acc1', 'g1');
    await db.groups.claimDueHistoryJob('acc1', 'w1');
    // Defer g1 far into the future so it is not due.
    await db.groups.releaseHistoryJob(paced.id, 'w1', { nextRunAt: Math.floor(Date.now() / 1000) + 3600 });

    const toCancel = await db.groups.enqueueBackfillJob('acc1', 'g2');
    await db.groups.claimDueHistoryJob('acc1', 'w1'); // g2 → running (only due job)
    await db.groups.requestCancelHistoryJob(toCancel.id); // g2 → canceling
    await db.groups.releaseHistoryJob(toCancel.id, 'w1', { nextRunAt: 0 });

    const next = await db.groups.claimDueHistoryJob('acc1', 'w2');
    assert.equal(next?.id, toCancel.id);
    assert.equal(next?.status, 'canceling');

    const sealed = await db.groups.markHistoryJobCanceled(toCancel.id, { fetchedCount: 0, savedCount: 0 });
    assert.equal(sealed?.status, 'canceled');
    assert.equal(sealed?.completionReason, 'operator');
    await db.close();
  });

  test('canceling jobs bypass nextRunAt so stopped paced jobs seal promptly', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const job = await db.groups.enqueueBackfillJob('acc1', 'g1');
    await db.groups.claimDueHistoryJob('acc1', 'w1');
    const future = Math.floor(Date.now() / 1000) + 3600;
    const asking = await db.groups.requestCancelHistoryJob(job.id);
    assert.equal(asking?.status, 'canceling');
    await db.groups.releaseHistoryJob(job.id, 'w1', { nextRunAt: future });

    const next = await db.groups.claimDueHistoryJob('acc1', 'w2');
    assert.equal(next?.id, job.id);
    assert.equal(next?.status, 'canceling');
    await db.close();
  });

  test('account leases: exclusive acquire, owner renew, expired steal', async () => {
    const db = await makeDb();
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
    const db = await makeDb();
    assert.equal(await db.accounts.acquireAccountLease('cfg-skew', 'w-old', 60), true);
    const pool = (db as unknown as { pool: { query: (text: string, values?: unknown[]) => Promise<unknown> } }).pool;
    await pool.query(
      'UPDATE account_leases SET expires_at = extract(epoch from now())::int + $2 WHERE account_id = $1',
      ['cfg-skew', 8 * 60 * 60],
    );

    assert.equal(await db.accounts.acquireAccountLease('cfg-skew', 'w-new', 60), true);
    const lease = (await db.accounts.listAccountLeases()).find((row) => row.leaseKey === 'cfg-skew');
    assert.equal(lease?.owner, 'w-new');
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// renameAccount
// ---------------------------------------------------------------------------

describe('renameAccount', () => {
  test('cascades rename to all related tables', async () => {
    const db = await makeDb();
    await db.accounts.upsertAccount({ accountId: 'old', profileDir: '/tmp' });
    await db.groups.upsertGroup('old', 'g1', 'G1');
    await db.messages.upsertMessage({ accountId: 'old', groupId: 'g1', messageId: '1', messageTime: 1000, content: 'x', rawJson: {} });
    await db.groups.createSession('old', 'g1', '1', '1');

    await db.accounts.renameAccount('old', 'new');

    assert.equal((await db.messages.listMessages({ accountId: 'old', groupId: 'g1', limit: 10 })).length, 0);
    assert.equal((await db.messages.listMessages({ accountId: 'new', groupId: 'g1', limit: 10 })).length, 1);
    assert.ok(await db.accounts.getAccount('new'));
    assert.equal(await db.accounts.getAccount('old'), undefined);
    const state = await db.groups.getState('new', 'g1');
    assert.equal(state.newestMid, '1');
    await db.close();
  });

  test('no-op when old === new', async () => {
    const db = await makeDb();
    await db.accounts.upsertAccount({ accountId: 'acc', profileDir: '/tmp' });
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
    const db = await makeDb();
    await seedAccount(db);
    await seedGroup(db, 'acc1', 'g1', 'G1');
    await seedMessages(db, 'acc1', 'g1', 3);

    let accounts = await db.accounts.listAccounts();
    assert.equal(Number(accounts[0].messageCount), 3);

    await db.messages.deleteMessages('acc1', 'g1');
    accounts = await db.accounts.listAccounts();
    assert.equal(Number(accounts[0].messageCount), 0);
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
    const groups = await db.groups.listGroups('acc1');
    assert.equal(groups.length, 1);
    assert.equal(Number(groups[0].messageCount), 3);
    assert.equal(Number(groups[0].firstMessageTime), 1000);
    assert.equal(Number(groups[0].lastMessageTime), 3000);
    await db.close();
  });

  test('messageCount excludes soft-deleted messages', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); await seedMessages(db, 'acc1', 'g1', 3);
    await db.messages.deleteMessages('acc1', 'g1');
    const groups = await db.groups.listGroups('acc1');
    assert.equal(Number(groups[0].messageCount), 0);
    await db.close();
  });

  test('includes crawl state fields when present', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    await db.groups.createSession('acc1', 'g1', '500', '100');
    const g = (await db.groups.listGroups('acc1'))[0];
    assert.equal(g.newestMid, '500');
    assert.equal(g.oldestMid, '100');
    await db.close();
  });

  test('orders groups by saved display order with name fallback', async () => {
    const db = await makeDb();
    await seedAccount(db);
    await db.groups.upsertGroup('acc1', 'g2', 'Beta');
    await db.groups.upsertGroup('acc1', 'g1', 'Alpha');
    await db.groups.upsertGroup('acc1', 'g3', 'Gamma');

    assert.deepEqual((await db.groups.listGroups('acc1')).map((group) => group.groupId), ['g1', 'g2', 'g3']);

    await db.groups.setGroupOrder('acc1', ['g3', 'g1', 'g2']);
    const ordered = await db.groups.listGroups('acc1');

    assert.deepEqual(ordered.map((group) => group.groupId), ['g3', 'g1', 'g2']);
    assert.deepEqual(ordered.map((group) => Number(group.displayOrder)), [0, 1, 2]);

    await db.groups.upsertGroup('acc1', 'g4', 'Delta');
    assert.deepEqual((await db.groups.listGroups('acc1')).map((group) => group.groupId), ['g3', 'g1', 'g2', 'g4']);
    await db.close();
  });

  test('getOpenGapCounts reports unsealed gaps after the first session', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    await db.groups.createSession('acc1', 'g1', '500', '100');
    await db.groups.createSession('acc1', 'g1', '900', '700');

    const gaps = await db.groups.getOpenGapCounts('acc1');
    assert.deepEqual(gaps, [{ accountId: 'acc1', groupId: 'g1', openGapCount: 1 }]);

    await db.close();
  });

  test('advanceOldestMid only moves the stored cursor toward older messages', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    await db.groups.createSession('acc1', 'g1', '500', '300');

    await db.groups.advanceOldestMid('acc1', 'g1', '400');
    assert.equal((await db.groups.getState('acc1', 'g1')).oldestMid, '300');

    await db.groups.advanceOldestMid('acc1', 'g1', '200');
    assert.equal((await db.groups.getState('acc1', 'g1')).oldestMid, '200');
    await db.close();
  });

  test('resetCrawlCursor explicitly overrides the monotonic guard', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    await db.groups.createSession('acc1', 'g1', '500', '300');

    await db.groups.resetCrawlCursor('acc1', 'g1', '450');
    assert.equal((await db.groups.getState('acc1', 'g1')).oldestMid, '450');
    await db.close();
  });

  test('without accountId returns all accounts\' groups', async () => {
    const db = await makeDb();
    await db.accounts.upsertAccount({ accountId: 'a1', profileDir: '/tmp/a' });
    await db.accounts.upsertAccount({ accountId: 'a2', profileDir: '/tmp/b' });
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
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    await seedMessages(db, 'acc1', 'g1', 5); // newest time=5000, id='500'
    const states = await db.groups.listGroupRealtimeStates('acc1');
    assert.equal(states.length, 1);
    assert.equal(states[0].newestMessageId, '500');
    assert.equal(states[0].messageCount, 5);
    await db.close();
  });

  test('newestMessageId excludes soft-deleted messages', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    await seedMessages(db, 'acc1', 'g1', 3); // ids 100,200,300
    await db.messages.deleteMessages('acc1', 'g1');
    // Insert a fresh non-deleted message
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '50', messageTime: 500, content: 'new', rawJson: {} });
    const states = await db.groups.listGroupRealtimeStates('acc1');
    assert.equal(states[0].newestMessageId, '50');
    assert.equal(states[0].messageCount, 1);
    await db.close();
  });

  test('returns undefined newestMessageId when group is empty', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    const states = await db.groups.listGroupRealtimeStates('acc1');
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
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000, content: 'before', rawJson: {} });
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '2', messageTime: 2000, content: 'target-a', rawJson: {} });
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '3', messageTime: 3000, content: 'target-b', rawJson: {} });

    assert.equal(await db.messages.findFirstMessageInRange('acc1', 'g1', 1500, 3500), '2');
    await db.close();
  });

  test('skips soft-deleted messages in the range', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db);
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000, content: 'before', rawJson: {} });
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '2', messageTime: 2000, content: 'deleted', rawJson: {} });
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '3', messageTime: 3000, content: 'live', rawJson: {} });
    await db.messages.deleteMessages('acc1', 'g1');
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '4', messageTime: 3000, content: 'replacement', rawJson: {} });

    assert.equal(await db.messages.findFirstMessageInRange('acc1', 'g1', 1500, 3500), '4');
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
    await db.groups.upsertGroup('acc1', 'g1', 'G1');
    await db.groups.setGroupTracked('acc1', 'g1', false);
    assert.equal(await db.messages.pruneNonGroupConversations('acc1'), 1);
    assert.equal((await db.groups.listGroups('acc1')).length, 0);
    await db.close();
  });

  test('keeps untracked groups that have live messages', async () => {
    const db = await makeDb();
    await seedAccount(db);
    await db.groups.upsertGroup('acc1', 'g1', 'G1');
    await db.groups.setGroupTracked('acc1', 'g1', false);
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1, content: 'x', rawJson: {} });
    assert.equal(await db.messages.pruneNonGroupConversations('acc1'), 0);
    await db.close();
  });

  test('prunes untracked group after all its messages are soft-deleted', async () => {
    const db = await makeDb();
    await seedAccount(db);
    await db.groups.upsertGroup('acc1', 'g1', 'G1');
    await db.groups.setGroupTracked('acc1', 'g1', false);
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1, content: 'x', rawJson: {} });
    await db.messages.deleteMessages('acc1', 'g1');
    assert.equal(await db.messages.pruneNonGroupConversations('acc1'), 1);
    await db.close();
  });

  test('keeps tracked groups regardless of message count', async () => {
    const db = await makeDb();
    await seedAccount(db); await seedGroup(db); // tracked=true by default, no messages
    assert.equal(await db.messages.pruneNonGroupConversations('acc1'), 0);
    assert.equal((await db.groups.listGroups('acc1')).length, 1);
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// user profile membership filters
// ---------------------------------------------------------------------------

describe('user profile filters', () => {
  test('accountId-only list/count scope to that account and dedupe cross-group members', async () => {
    const db = await makeDb();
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

    const profiles = await db.users.listUserProfiles({ accountId: 'acc1' });
    assert.deepEqual(profiles.map((row) => row.uid).sort(), ['u1', 'u2']);
    assert.equal(await db.users.countUserProfiles({ accountId: 'acc1' }), 2);
    await db.close();
  });

  test('accountId + groupId list/count scope to that group', async () => {
    const db = await makeDb();
    await seedAccount(db, 'acc1');
    await seedGroup(db, 'acc1', 'g1', 'A1-G1');
    await seedGroup(db, 'acc1', 'g2', 'A1-G2');

    await db.users.upsertUserProfile({ uid: 'u1', screenName: 'User 1', verified: 0 });
    await db.users.upsertUserProfile({ uid: 'u2', screenName: 'User 2', verified: 0 });

    await db.users.upsertGroupMember('acc1', 'g1', 'u1');
    await db.users.upsertGroupMember('acc1', 'g2', 'u2');

    const profiles = await db.users.listUserProfiles({ accountId: 'acc1', groupId: 'g1' });
    assert.deepEqual(profiles.map((row) => row.uid), ['u1']);
    assert.equal(await db.users.countUserProfiles({ accountId: 'acc1', groupId: 'g1' }), 1);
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
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: 1000, content: 'pic', rawJson: {} });
    await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: '2', messageTime: 2000, content: 'text', rawJson: {} });
    await db.messages.upsertAsset({ accountId: 'acc1', groupId: 'g1', messageId: '1', assetType: 'image', assetKey: 'img1.jpg', url: 'https://cdn/img1.jpg' });

    const msgs = await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 });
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
      await db.messages.upsertMessage({ accountId: 'acc1', groupId: 'g1', messageId: String(i), messageTime: i * 1000, content: `m${i}`, rawJson: {} });
    }
    // Attach asset to message at chunk boundary
    await db.messages.upsertAsset({ accountId: 'acc1', groupId: 'g1', messageId: '151', assetType: 'image', assetKey: 'x.jpg', url: 'https://cdn/x.jpg' });
    const msgs = await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 160 });
    const msg151 = msgs.find((m) => m.messageId === '151');
    assert.ok(msg151);
    assert.equal((msg151.assets as unknown[]).length, 1);
    await db.close();
  });
});
