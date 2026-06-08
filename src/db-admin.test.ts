/**
 * Integration tests for admin-facing DB methods added for the stats/export/jobs features.
 *   npx tsx --test src/db-admin.test.ts
 */
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ChatDatabase } from './db.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeDb(): ChatDatabase {
  return new ChatDatabase(':memory:');
}

function seedAccount(db: ChatDatabase, accountId = 'acc1', screenName = 'TestUser'): void {
  db.upsertAccount({ accountId, profileDir: '/tmp/test', screenName });
}

function seedGroup(db: ChatDatabase, accountId = 'acc1', groupId = 'g1', name = 'TestGroup'): void {
  db.upsertGroup(accountId, groupId, name);
}

function seedMessage(
  db: ChatDatabase,
  opts: {
    accountId?: string;
    groupId?: string;
    messageId: string;
    messageTime: number;
    content?: string;
    senderUid?: string;
    senderName?: string;
  },
): void {
  db.upsertMessage({
    accountId: opts.accountId ?? 'acc1',
    groupId: opts.groupId ?? 'g1',
    messageId: opts.messageId,
    messageTime: opts.messageTime,
    content: opts.content ?? 'hello',
    senderUid: opts.senderUid ?? 'u1',
    senderName: opts.senderName ?? 'Alice',
    rawJson: {},
  });
}

// Representative unix timestamps (seconds)
// 2024-01-01 00:00:00 UTC
const DAY1 = 1704067200;
// 2024-01-02 00:00:00 UTC
const DAY2 = 1704153600;
// 2024-01-08 00:00:00 UTC (next ISO week)
const DAY8 = 1704672000;
// 2024-02-01 00:00:00 UTC (next month)
const FEB1 = 1706745600;

// ---------------------------------------------------------------------------
// exportMessages
// ---------------------------------------------------------------------------

describe('exportMessages', () => {
  test('returns all messages for a group in chronological order', () => {
    const db = makeDb();
    seedAccount(db); seedGroup(db);
    seedMessage(db, { messageId: '3', messageTime: DAY1 + 200, content: 'c' });
    seedMessage(db, { messageId: '1', messageTime: DAY1, content: 'a' });
    seedMessage(db, { messageId: '2', messageTime: DAY1 + 100, content: 'b' });

    const rows = db.exportMessages({ accountId: 'acc1', groupId: 'g1' });
    assert.equal(rows.length, 3);
    assert.equal(rows[0].messageId, '1');
    assert.equal(rows[1].messageId, '2');
    assert.equal(rows[2].messageId, '3');
    db.close();
  });

  test('filters by from timestamp (inclusive)', () => {
    const db = makeDb();
    seedAccount(db); seedGroup(db);
    seedMessage(db, { messageId: '1', messageTime: DAY1 });
    seedMessage(db, { messageId: '2', messageTime: DAY2 });

    const rows = db.exportMessages({ accountId: 'acc1', groupId: 'g1', from: DAY2 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].messageId, '2');
    db.close();
  });

  test('filters by to timestamp (inclusive)', () => {
    const db = makeDb();
    seedAccount(db); seedGroup(db);
    seedMessage(db, { messageId: '1', messageTime: DAY1 });
    seedMessage(db, { messageId: '2', messageTime: DAY2 });

    const rows = db.exportMessages({ accountId: 'acc1', groupId: 'g1', to: DAY1 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].messageId, '1');
    db.close();
  });

  test('filters by both from and to', () => {
    const db = makeDb();
    seedAccount(db); seedGroup(db);
    seedMessage(db, { messageId: '1', messageTime: DAY1 });
    seedMessage(db, { messageId: '2', messageTime: DAY2 });
    seedMessage(db, { messageId: '3', messageTime: DAY8 });

    const rows = db.exportMessages({ accountId: 'acc1', groupId: 'g1', from: DAY2, to: DAY2 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].messageId, '2');
    db.close();
  });

  test('does not include deleted messages', () => {
    const db = makeDb();
    seedAccount(db); seedGroup(db);
    seedMessage(db, { messageId: '1', messageTime: DAY1 });
    db.deleteMessages('acc1', 'g1');

    const rows = db.exportMessages({ accountId: 'acc1', groupId: 'g1' });
    assert.equal(rows.length, 0);
    db.close();
  });

  test('resolves senderName from users table when message has no senderName', () => {
    const db = makeDb();
    seedAccount(db); seedGroup(db);
    db.upsertUser({ accountId: 'acc1', uid: 'u99', screenName: 'UserFromTable', rawJson: {} });
    db.upsertMessage({
      accountId: 'acc1', groupId: 'g1',
      messageId: '1', messageTime: DAY1,
      senderUid: 'u99', senderName: undefined, // no name on message
      content: 'hi', rawJson: {},
    });

    const rows = db.exportMessages({ accountId: 'acc1', groupId: 'g1' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].senderName, 'UserFromTable');
    db.close();
  });

  test('returns empty array when group has no messages', () => {
    const db = makeDb();
    seedAccount(db); seedGroup(db);

    const rows = db.exportMessages({ accountId: 'acc1', groupId: 'g1' });
    assert.equal(rows.length, 0);
    db.close();
  });

  test('does not include messages from other groups', () => {
    const db = makeDb();
    seedAccount(db);
    seedGroup(db, 'acc1', 'g1');
    seedGroup(db, 'acc1', 'g2', 'OtherGroup');
    seedMessage(db, { messageId: '1', groupId: 'g1', messageTime: DAY1 });
    seedMessage(db, { messageId: '2', groupId: 'g2', messageTime: DAY1 });

    const rows = db.exportMessages({ accountId: 'acc1', groupId: 'g1' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].messageId, '1');
    db.close();
  });
});

// ---------------------------------------------------------------------------
// getKeywordTimeSeries
// ---------------------------------------------------------------------------

describe('getKeywordTimeSeries', () => {
  test('returns empty array when no messages match keyword', () => {
    const db = makeDb();
    seedAccount(db); seedGroup(db);
    seedMessage(db, { messageId: '1', messageTime: DAY1, content: 'hello world' });

    const rows = db.getKeywordTimeSeries('xyz', 'daily');
    assert.equal(rows.length, 0);
    db.close();
  });

  test('groups by day', () => {
    const db = makeDb();
    seedAccount(db); seedGroup(db);
    seedMessage(db, { messageId: '1', messageTime: DAY1, content: 'foo bar' });
    seedMessage(db, { messageId: '2', messageTime: DAY1 + 3600, content: 'foo baz' });
    seedMessage(db, { messageId: '3', messageTime: DAY2, content: 'foo qux' });

    const rows = db.getKeywordTimeSeries('foo', 'daily');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].count, 2); // two messages on DAY1
    assert.equal(rows[1].count, 1); // one message on DAY2
    db.close();
  });

  test('groups by month', () => {
    const db = makeDb();
    seedAccount(db); seedGroup(db);
    seedMessage(db, { messageId: '1', messageTime: DAY1, content: 'keyword' });
    seedMessage(db, { messageId: '2', messageTime: DAY2, content: 'keyword' });
    seedMessage(db, { messageId: '3', messageTime: FEB1, content: 'keyword' });

    const rows = db.getKeywordTimeSeries('keyword', 'monthly');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].count, 2); // January: DAY1 + DAY2
    assert.equal(rows[1].count, 1); // February: FEB1
    db.close();
  });

  test('filters by accountId', () => {
    const db = makeDb();
    seedAccount(db, 'acc1'); seedGroup(db, 'acc1', 'g1');
    seedAccount(db, 'acc2'); seedGroup(db, 'acc2', 'g2');
    seedMessage(db, { accountId: 'acc1', groupId: 'g1', messageId: '1', messageTime: DAY1, content: 'test' });
    seedMessage(db, { accountId: 'acc2', groupId: 'g2', messageId: '2', messageTime: DAY1, content: 'test' });

    const rows = db.getKeywordTimeSeries('test', 'daily', 'acc1');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].count, 1);
    db.close();
  });

  test('filters by groupId', () => {
    const db = makeDb();
    seedAccount(db);
    seedGroup(db, 'acc1', 'g1');
    seedGroup(db, 'acc1', 'g2', 'OtherGroup');
    seedMessage(db, { groupId: 'g1', messageId: '1', messageTime: DAY1, content: 'test' });
    seedMessage(db, { groupId: 'g2', messageId: '2', messageTime: DAY1, content: 'test' });

    const rows = db.getKeywordTimeSeries('test', 'daily', 'acc1', 'g1');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].count, 1);
    db.close();
  });

  test('handles % and _ as literal characters in keyword', () => {
    const db = makeDb();
    seedAccount(db); seedGroup(db);
    seedMessage(db, { messageId: '1', messageTime: DAY1, content: '50% off' });
    seedMessage(db, { messageId: '2', messageTime: DAY1 + 100, content: '50x off' }); // should NOT match

    const rows = db.getKeywordTimeSeries('50%', 'daily');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].count, 1);
    db.close();
  });

  test('excludes deleted messages', () => {
    const db = makeDb();
    seedAccount(db); seedGroup(db);
    seedMessage(db, { messageId: '1', messageTime: DAY1, content: 'findme' });
    db.deleteMessages('acc1', 'g1');

    const rows = db.getKeywordTimeSeries('findme', 'daily');
    assert.equal(rows.length, 0);
    db.close();
  });

  test('rows are sorted chronologically', () => {
    const db = makeDb();
    seedAccount(db); seedGroup(db);
    seedMessage(db, { messageId: '3', messageTime: DAY8, content: 'word' });
    seedMessage(db, { messageId: '1', messageTime: DAY1, content: 'word' });
    seedMessage(db, { messageId: '2', messageTime: DAY2, content: 'word' });

    const rows = db.getKeywordTimeSeries('word', 'daily');
    assert.equal(rows.length, 3);
    assert.ok(rows[0].label < rows[1].label);
    assert.ok(rows[1].label < rows[2].label);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// listHistoryJobsAdmin
// ---------------------------------------------------------------------------

describe('listHistoryJobsAdmin', () => {
  test('returns empty result when no jobs exist', () => {
    const db = makeDb();
    const { jobs, total } = db.listHistoryJobsAdmin({});
    assert.equal(jobs.length, 0);
    assert.equal(total, 0);
    db.close();
  });

  test('returns all jobs with correct total', () => {
    const db = makeDb();
    seedAccount(db, 'acc1'); seedGroup(db, 'acc1', 'g1');
    seedAccount(db, 'acc2'); seedGroup(db, 'acc2', 'g2');
    const j1 = db.enqueueHistoryJob('acc1', 'g1', 20);
    db.failHistoryJob(j1.id, 'error!');
    db.enqueueHistoryJob('acc2', 'g2', 20);

    const { jobs, total } = db.listHistoryJobsAdmin({});
    assert.equal(total, 2);
    assert.equal(jobs.length, 2);
    db.close();
  });

  test('filters by accountId', () => {
    const db = makeDb();
    seedAccount(db, 'acc1'); seedGroup(db, 'acc1', 'g1');
    seedAccount(db, 'acc2'); seedGroup(db, 'acc2', 'g2');
    db.enqueueHistoryJob('acc1', 'g1', 20);
    const j2 = db.enqueueHistoryJob('acc2', 'g2', 20);
    db.failHistoryJob(j2.id, 'err');

    const { jobs, total } = db.listHistoryJobsAdmin({ accountId: 'acc1' });
    assert.equal(total, 1);
    assert.equal(jobs[0].accountId, 'acc1');
    db.close();
  });

  test('filters by status', () => {
    const db = makeDb();
    seedAccount(db); seedGroup(db);
    const j1 = db.enqueueHistoryJob('acc1', 'g1', 20);
    db.failHistoryJob(j1.id, 'bad');

    // now enqueue another (g1 is free again)
    seedGroup(db, 'acc1', 'g2', 'Group2');
    db.enqueueHistoryJob('acc1', 'g2', 20);

    const failed = db.listHistoryJobsAdmin({ status: 'failed' });
    assert.equal(failed.total, 1);
    assert.equal(failed.jobs[0].status, 'failed');

    const queued = db.listHistoryJobsAdmin({ status: 'queued' });
    assert.equal(queued.total, 1);
    assert.equal(queued.jobs[0].status, 'queued');
    db.close();
  });

  test('pagination: limit and offset', () => {
    const db = makeDb();
    seedAccount(db);
    for (let i = 1; i <= 5; i++) {
      seedGroup(db, 'acc1', `g${i}`, `Group${i}`);
      const j = db.enqueueHistoryJob('acc1', `g${i}`, 20);
      db.failHistoryJob(j.id, 'done'); // complete so next enqueue works
    }

    const page1 = db.listHistoryJobsAdmin({ limit: 2, offset: 0 });
    assert.equal(page1.total, 5);
    assert.equal(page1.jobs.length, 2);

    const page2 = db.listHistoryJobsAdmin({ limit: 2, offset: 2 });
    assert.equal(page2.jobs.length, 2);

    const page3 = db.listHistoryJobsAdmin({ limit: 2, offset: 4 });
    assert.equal(page3.jobs.length, 1);

    // no duplicates across pages
    const allIds = [...page1.jobs, ...page2.jobs, ...page3.jobs].map((j) => j.id);
    assert.equal(new Set(allIds).size, 5);
    db.close();
  });

  test('includes groupName and accountLabel from joins', () => {
    const db = makeDb();
    seedAccount(db, 'acc1', 'MyAccount');
    seedGroup(db, 'acc1', 'g1', 'MyGroup');
    db.enqueueHistoryJob('acc1', 'g1', 20);

    const { jobs } = db.listHistoryJobsAdmin({});
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].groupName, 'MyGroup');
    assert.equal(jobs[0].accountLabel, 'MyAccount');
    db.close();
  });

  test('returns jobs ordered newest first', () => {
    const db = makeDb();
    seedAccount(db);
    seedGroup(db, 'acc1', 'g1'); seedGroup(db, 'acc1', 'g2', 'G2');
    const j1 = db.enqueueHistoryJob('acc1', 'g1', 20);
    db.failHistoryJob(j1.id, 'done');
    const j2 = db.enqueueHistoryJob('acc1', 'g2', 20);

    const { jobs } = db.listHistoryJobsAdmin({});
    assert.equal(jobs[0].id, j2.id); // most recent first
    assert.equal(jobs[1].id, j1.id);
    db.close();
  });
});
