import { BOOTSTRAP_OWNER_ID } from './db/ownership.js';
/**
 * Integration tests for admin-facing DB methods added for the stats/export/jobs features.
 *   npx tsx --test src/db-admin.test.ts
 */
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ChatDatabase } from './db/index.js';
import { createTestDatabase } from './db/testing.js';
import type { HistoryJobRecord } from './db/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function makeDb(): Promise<ChatDatabase> {
  return createTestDatabase();
}

async function seedAccount(db: ChatDatabase, accountId = 'acc1', screenName = 'TestUser'): Promise<void> {
  await db.accounts.upsertAccount({
    ownerUserId: BOOTSTRAP_OWNER_ID,
    accountId,
    profileDir: `/tmp/test-${accountId}`,
    screenName,
  });
}

async function seedGroup(
  db: ChatDatabase,
  accountId = 'acc1',
  groupId = 'g1',
  name = 'TestGroup',
): Promise<void> {
  await db.groups.upsertGroup(accountId, groupId, name);
}

async function seedMessage(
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
): Promise<void> {
  await db.messages.upsertMessage({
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
const DAY1 = 1704067200 satisfies number;
// 2024-01-02 00:00:00 UTC
const DAY2 = 1704153600 satisfies number;
// 2024-01-08 00:00:00 UTC (next ISO week)
const DAY8 = 1704672000 satisfies number;
// 2024-02-01 00:00:00 UTC (next month)
const FEB1 = 1706745600 satisfies number;

// ---------------------------------------------------------------------------
// exportMessages
// ---------------------------------------------------------------------------

describe('exportMessages', () => {
  test('returns all messages for a group in chronological order', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessage(db, { messageId: '3', messageTime: DAY1 + 200, content: 'c' });
    await seedMessage(db, { messageId: '1', messageTime: DAY1, content: 'a' });
    await seedMessage(db, { messageId: '2', messageTime: DAY1 + 100, content: 'b' });

    const rows: Awaited<ReturnType<typeof db.messages.exportMessages>> = await db.messages.exportMessages({
      accountId: 'acc1',
      groupId: 'g1',
    });
    assert.equal(rows.length, 3);
    assert.equal(rows[0].messageId, '1');
    assert.equal(rows[1].messageId, '2');
    assert.equal(rows[2].messageId, '3');
    await db.close();
  });

  test('filters by from timestamp (inclusive)', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessage(db, { messageId: '1', messageTime: DAY1 });
    await seedMessage(db, { messageId: '2', messageTime: DAY2 });

    const rows: Awaited<ReturnType<typeof db.messages.exportMessages>> = await db.messages.exportMessages({
      accountId: 'acc1',
      groupId: 'g1',
      from: DAY2,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].messageId, '2');
    await db.close();
  });

  test('filters by to timestamp (inclusive)', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessage(db, { messageId: '1', messageTime: DAY1 });
    await seedMessage(db, { messageId: '2', messageTime: DAY2 });

    const rows: Awaited<ReturnType<typeof db.messages.exportMessages>> = await db.messages.exportMessages({
      accountId: 'acc1',
      groupId: 'g1',
      to: DAY1,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].messageId, '1');
    await db.close();
  });

  test('filters by both from and to', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessage(db, { messageId: '1', messageTime: DAY1 });
    await seedMessage(db, { messageId: '2', messageTime: DAY2 });
    await seedMessage(db, { messageId: '3', messageTime: DAY8 });

    const rows: Awaited<ReturnType<typeof db.messages.exportMessages>> = await db.messages.exportMessages({
      accountId: 'acc1',
      groupId: 'g1',
      from: DAY2,
      to: DAY2,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].messageId, '2');
    await db.close();
  });

  test('filters by a literal keyword in message content', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessage(db, { messageId: '1', messageTime: DAY1, content: '50% off today' });
    await seedMessage(db, { messageId: '2', messageTime: DAY1 + 1, content: '50x off today' });
    await seedMessage(db, {
      messageId: '3',
      messageTime: DAY1 + 2,
      content: 'unrelated',
      senderName: '50% sender',
    });

    const rows: Awaited<ReturnType<typeof db.messages.exportMessages>> = await db.messages.exportMessages({
      accountId: 'acc1',
      groupId: 'g1',
      keyword: '50%',
    });
    assert.deepEqual(
      rows.map((row) => row.messageId),
      ['1'],
    );
    await db.close();
  });

  test('matches any keyword when the export filter contains comma/newline-separated terms', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessage(db, { messageId: '1', messageTime: DAY1, content: 'alpha only' });
    await seedMessage(db, { messageId: '2', messageTime: DAY1 + 1, content: 'beta only' });
    await seedMessage(db, { messageId: '3', messageTime: DAY1 + 2, content: 'gamma only' });

    const rows: Awaited<ReturnType<typeof db.messages.exportMessages>> = await db.messages.exportMessages({
      accountId: 'acc1',
      groupId: 'g1',
      keyword: ' alpha, beta\n',
    });
    assert.deepEqual(
      rows.map((row) => row.messageId),
      ['1', '2'],
    );
    await db.close();
  });

  test('does not include deleted messages', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessage(db, { messageId: '1', messageTime: DAY1 });
    await db.messages.deleteMessages('acc1', 'g1');

    const rows: Awaited<ReturnType<typeof db.messages.exportMessages>> = await db.messages.exportMessages({
      accountId: 'acc1',
      groupId: 'g1',
    });
    assert.equal(rows.length, 0);
    await db.close();
  });

  test('resolves senderName from users table when message has no senderName', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await db.messages.upsertUser({ accountId: 'acc1', uid: 'u99', screenName: 'UserFromTable', rawJson: {} });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: DAY1,
      senderUid: 'u99',
      senderName: undefined, // no name on message
      content: 'hi',
      rawJson: {},
    });

    const rows: Awaited<ReturnType<typeof db.messages.exportMessages>> = await db.messages.exportMessages({
      accountId: 'acc1',
      groupId: 'g1',
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].senderName, 'UserFromTable');
    await db.close();
  });

  test('exports persisted quote data and parses historical quote envelopes when quote is null', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const legacyContent = '「无 @ 的引用正文」\n- - - - - - - - - - - - - - -\n回复' satisfies string;
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '5333638821448914',
      messageTime: DAY1,
      senderUid: 'outer-1',
      senderName: '某翀要修生养息',
      content: legacyContent,
      quote: null,
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '5333618395449930',
      messageTime: DAY1 + 1,
      senderUid: 'outer-2',
      senderName: '某翀要修生养息',
      content: '「另一段无 @ 引用」\n- - - - - - - - - - - - - - -\n继续',
      quote: {
        sender: '_86cc',
        messageId: '5333617553181844',
        quotedContent: '另一段无 @ 引用',
        text: '继续',
        nested: null,
      },
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '5333618395449931',
      messageTime: DAY1 + 2,
      senderUid: 'outer-3',
      senderName: '某翀要修生养息',
      content: '「坏结构引用」\n- - - - - - - - - - - - - - -\n回退解析',
      quote: {
        sender: 42,
        text: { shouldNotLeak: 'arbitrary JSON' },
        nested: { quotedContent: { alsoBad: true } },
      },
      rawJson: {},
    });

    const rows: Awaited<ReturnType<typeof db.messages.exportMessages>> = await db.messages.exportMessages({
      accountId: 'acc1',
      groupId: 'g1',
    });
    assert.equal(rows[0]?.quote?.quotedContent, '无 @ 的引用正文');
    assert.equal(rows[0]?.quote?.sender, null);
    assert.equal(rows[1]?.quote?.sender, '_86cc');
    assert.equal(rows[1]?.quote?.messageId, '5333617553181844');
    assert.equal(rows[2]?.quote?.quotedContent, '坏结构引用');
    assert.equal(rows[2]?.quote?.sender, null);
    assert.equal(rows[2]?.quote?.text, '回退解析');
    await db.close();
  });

  test('returns empty array when group has no messages', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    const rows: Awaited<ReturnType<typeof db.messages.exportMessages>> = await db.messages.exportMessages({
      accountId: 'acc1',
      groupId: 'g1',
    });
    assert.equal(rows.length, 0);
    await db.close();
  });

  test('does not include messages from other groups', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db, 'acc1', 'g1');
    await seedGroup(db, 'acc1', 'g2', 'OtherGroup');
    await seedMessage(db, { messageId: '1', groupId: 'g1', messageTime: DAY1 });
    await seedMessage(db, { messageId: '2', groupId: 'g2', messageTime: DAY1 });

    const rows: Awaited<ReturnType<typeof db.messages.exportMessages>> = await db.messages.exportMessages({
      accountId: 'acc1',
      groupId: 'g1',
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].messageId, '1');
    await db.close();
  });

  test('analysis samples include both the beginning and end of a large range', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessage(db, { messageId: '1', messageTime: DAY1 + 1 });
    await seedMessage(db, { messageId: '2', messageTime: DAY1 + 2 });
    await seedMessage(db, { messageId: '3', messageTime: DAY1 + 3 });
    await seedMessage(db, { messageId: '4', messageTime: DAY1 + 4 });
    await seedMessage(db, { messageId: '5', messageTime: DAY1 + 5 });

    const rows: Array<{ messageId: string }> = await db.messages.sampleMessagesAcrossRange(
      { accountId: 'acc1', groupId: 'g1', limit: 4, order: 'asc' },
      5,
    );
    assert.deepEqual(
      rows.map((row) => row.messageId),
      ['1', '2', '4', '5'],
    );
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// listUserMessagesForExport
// ---------------------------------------------------------------------------

describe('listUserMessagesForExport', () => {
  test('returns only the sender’s messages, chronological, with hydrated assets', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessage(db, { messageId: '2', messageTime: DAY1 + 100, senderUid: 'u1', senderName: 'Alice' });
    await seedMessage(db, { messageId: '1', messageTime: DAY1, senderUid: 'u1', senderName: 'Alice' });
    await seedMessage(db, { messageId: '3', messageTime: DAY1 + 200, senderUid: 'u2', senderName: 'Bob' });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: 'system-1',
      messageTime: DAY1 + 150,
      senderUid: 'u1',
      senderName: 'Alice',
      content: 'Alice 加入了群',
      isSystem: true,
      messageKind: 'system_notice',
      rawJson: {},
    });
    await db.messages.upsertAsset({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      assetType: 'image',
      assetKey: 'pid-1',
      url: 'https://wx1.sinaimg.cn/large/a.jpg',
      rawJson: {},
    });

    const result: Awaited<ReturnType<typeof db.messages.listUserMessagesForExport>> =
      await db.messages.listUserMessagesForExport({
        accountId: 'acc1',
        groupId: 'g1',
        senderUid: 'u1',
      });
    assert.equal(result.truncated, false);
    assert.deepEqual(
      result.rows.map((row) => String(row.messageId)),
      ['1', '2'],
    );
    const first: Record<string, unknown> = result.rows[0]!;
    const assets = first.assets as Array<Record<string, unknown>>;
    assert.equal(assets.length, 1);
    assert.equal(assets[0]!.assetType, 'image');
    await db.close();
  });

  test('respects the time range and reports truncation past the limit', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessage(db, { messageId: '1', messageTime: DAY1, senderUid: 'u1' });
    await seedMessage(db, { messageId: '2', messageTime: DAY2, senderUid: 'u1' });
    await seedMessage(db, { messageId: '3', messageTime: DAY8, senderUid: 'u1' });

    const ranged: Awaited<ReturnType<typeof db.messages.listUserMessagesForExport>> =
      await db.messages.listUserMessagesForExport({
        accountId: 'acc1',
        groupId: 'g1',
        senderUid: 'u1',
        from: DAY1,
        to: DAY2,
      });
    assert.deepEqual(
      ranged.rows.map((row) => String(row.messageId)),
      ['1', '2'],
    );

    const truncated: Awaited<ReturnType<typeof db.messages.listUserMessagesForExport>> =
      await db.messages.listUserMessagesForExport({
        accountId: 'acc1',
        groupId: 'g1',
        senderUid: 'u1',
        limit: 2,
      });
    assert.equal(truncated.rows.length, 2);
    assert.equal(truncated.truncated, true);
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// getKeywordTimeSeries
// ---------------------------------------------------------------------------

describe('getKeywordTimeSeries', () => {
  test('returns empty array when no messages match keyword', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessage(db, { messageId: '1', messageTime: DAY1, content: 'hello world' });

    const rows: Awaited<ReturnType<typeof db.keywords.getKeywordTimeSeries>> =
      await db.keywords.getKeywordTimeSeries('xyz', 'daily');
    assert.equal(rows.length, 0);
    await db.close();
  });

  test('groups by day', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessage(db, { messageId: '1', messageTime: DAY1, content: 'foo bar' });
    await seedMessage(db, { messageId: '2', messageTime: DAY1 + 3600, content: 'foo baz' });
    await seedMessage(db, { messageId: '3', messageTime: DAY2, content: 'foo qux' });

    const rows: Awaited<ReturnType<typeof db.keywords.getKeywordTimeSeries>> =
      await db.keywords.getKeywordTimeSeries('foo', 'daily');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].count, 2); // two messages on DAY1
    assert.equal(rows[1].count, 1); // one message on DAY2
    await db.close();
  });

  test('groups by month', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessage(db, { messageId: '1', messageTime: DAY1, content: 'keyword' });
    await seedMessage(db, { messageId: '2', messageTime: DAY2, content: 'keyword' });
    await seedMessage(db, { messageId: '3', messageTime: FEB1, content: 'keyword' });

    const rows: Awaited<ReturnType<typeof db.keywords.getKeywordTimeSeries>> =
      await db.keywords.getKeywordTimeSeries('keyword', 'monthly');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].count, 2); // January: DAY1 + DAY2
    assert.equal(rows[1].count, 1); // February: FEB1
    await db.close();
  });

  test('filters by accountId', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db, 'acc1');
    await seedGroup(db, 'acc1', 'g1');
    await seedAccount(db, 'acc2');
    await seedGroup(db, 'acc2', 'g2');
    await seedMessage(db, {
      accountId: 'acc1',
      groupId: 'g1',
      messageId: '1',
      messageTime: DAY1,
      content: 'test',
    });
    await seedMessage(db, {
      accountId: 'acc2',
      groupId: 'g2',
      messageId: '2',
      messageTime: DAY1,
      content: 'test',
    });

    const rows: Awaited<ReturnType<typeof db.keywords.getKeywordTimeSeries>> =
      await db.keywords.getKeywordTimeSeries('test', 'daily', 'acc1');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].count, 1);
    await db.close();
  });

  test('filters by groupId', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db, 'acc1', 'g1');
    await seedGroup(db, 'acc1', 'g2', 'OtherGroup');
    await seedMessage(db, { groupId: 'g1', messageId: '1', messageTime: DAY1, content: 'test' });
    await seedMessage(db, { groupId: 'g2', messageId: '2', messageTime: DAY1, content: 'test' });

    const rows: Awaited<ReturnType<typeof db.keywords.getKeywordTimeSeries>> =
      await db.keywords.getKeywordTimeSeries('test', 'daily', 'acc1', 'g1');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].count, 1);
    await db.close();
  });

  test('handles % and _ as literal characters in keyword', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessage(db, { messageId: '1', messageTime: DAY1, content: '50% off' });
    await seedMessage(db, { messageId: '2', messageTime: DAY1 + 100, content: '50x off' }); // should NOT match

    const rows: Awaited<ReturnType<typeof db.keywords.getKeywordTimeSeries>> =
      await db.keywords.getKeywordTimeSeries('50%', 'daily');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].count, 1);
    await db.close();
  });

  test('excludes deleted messages', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessage(db, { messageId: '1', messageTime: DAY1, content: 'findme' });
    await db.messages.deleteMessages('acc1', 'g1');

    const rows: Awaited<ReturnType<typeof db.keywords.getKeywordTimeSeries>> =
      await db.keywords.getKeywordTimeSeries('findme', 'daily');
    assert.equal(rows.length, 0);
    await db.close();
  });

  test('rows are sorted chronologically', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await seedMessage(db, { messageId: '3', messageTime: DAY8, content: 'word' });
    await seedMessage(db, { messageId: '1', messageTime: DAY1, content: 'word' });
    await seedMessage(db, { messageId: '2', messageTime: DAY2, content: 'word' });

    const rows: Awaited<ReturnType<typeof db.keywords.getKeywordTimeSeries>> =
      await db.keywords.getKeywordTimeSeries('word', 'daily');
    assert.equal(rows.length, 3);
    assert.ok(rows[0].label < rows[1].label);
    assert.ok(rows[1].label < rows[2].label);
    await db.close();
  });
});

// ---------------------------------------------------------------------------
// listHistoryJobsAdmin
// ---------------------------------------------------------------------------

describe('listHistoryJobsAdmin', () => {
  async function failJob(db: ChatDatabase, accountId: string, jobId: number, error: string): Promise<void> {
    const owner: string = `admin-test#${jobId}`;
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob(accountId, owner);
    assert.equal(claimed?.id, jobId);
    assert.ok(claimed);
    await db.groups.failHistoryJob(jobId, error, {}, { owner, claimGeneration: claimed.claimGeneration });
  }

  test('returns empty result when no jobs exist', async () => {
    const db: ChatDatabase = await makeDb();
    const { jobs, total }: Awaited<ReturnType<typeof db.groups.listHistoryJobsAdmin>> =
      await db.groups.listHistoryJobsAdmin({});
    assert.equal(jobs.length, 0);
    assert.equal(total, 0);
    await db.close();
  });

  test('returns all jobs with correct total', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db, 'acc1');
    await seedGroup(db, 'acc1', 'g1');
    await seedAccount(db, 'acc2');
    await seedGroup(db, 'acc2', 'g2');
    const j1: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    await failJob(db, 'acc1', j1.id, 'error!');
    await db.groups.enqueueHistoryJob('acc2', 'g2', 20);

    const { jobs, total }: Awaited<ReturnType<typeof db.groups.listHistoryJobsAdmin>> =
      await db.groups.listHistoryJobsAdmin({});
    assert.equal(total, 2);
    assert.equal(jobs.length, 2);
    await db.close();
  });

  test('filters by accountId', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db, 'acc1');
    await seedGroup(db, 'acc1', 'g1');
    await seedAccount(db, 'acc2');
    await seedGroup(db, 'acc2', 'g2');
    await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    const j2: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc2', 'g2', 20);
    await failJob(db, 'acc2', j2.id, 'err');

    const { jobs, total }: Awaited<ReturnType<typeof db.groups.listHistoryJobsAdmin>> =
      await db.groups.listHistoryJobsAdmin({ accountId: 'acc1' });
    assert.equal(total, 1);
    assert.equal(jobs[0].accountId, 'acc1');
    await db.close();
  });

  test('filters by status', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const j1: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    await failJob(db, 'acc1', j1.id, 'bad');

    // now enqueue another (g1 is free again)
    await seedGroup(db, 'acc1', 'g2', 'Group2');
    await db.groups.enqueueHistoryJob('acc1', 'g2', 20);

    const failed: Awaited<ReturnType<typeof db.groups.listHistoryJobsAdmin>> =
      await db.groups.listHistoryJobsAdmin({ status: 'failed' });
    assert.equal(failed.total, 1);
    assert.equal(failed.jobs[0].status, 'failed');

    const queued: Awaited<ReturnType<typeof db.groups.listHistoryJobsAdmin>> =
      await db.groups.listHistoryJobsAdmin({ status: 'queued' });
    assert.equal(queued.total, 1);
    assert.equal(queued.jobs[0].status, 'queued');
    await db.close();
  });

  test('pagination: limit and offset', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    for (let i: number = 1; i <= 5; i++) {
      await seedGroup(db, 'acc1', `g${i}`, `Group${i}`);
      const j: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', `g${i}`, 20);
      await failJob(db, 'acc1', j.id, 'done'); // complete so next enqueue works
    }

    const page1: Awaited<ReturnType<typeof db.groups.listHistoryJobsAdmin>> =
      await db.groups.listHistoryJobsAdmin({ limit: 2, offset: 0 });
    assert.equal(page1.total, 5);
    assert.equal(page1.jobs.length, 2);

    const page2: Awaited<ReturnType<typeof db.groups.listHistoryJobsAdmin>> =
      await db.groups.listHistoryJobsAdmin({ limit: 2, offset: 2 });
    assert.equal(page2.jobs.length, 2);

    const page3: Awaited<ReturnType<typeof db.groups.listHistoryJobsAdmin>> =
      await db.groups.listHistoryJobsAdmin({ limit: 2, offset: 4 });
    assert.equal(page3.jobs.length, 1);

    // no duplicates across pages
    const allIds: number[] = [...page1.jobs, ...page2.jobs, ...page3.jobs].map((j) => j.id);
    assert.equal(new Set(allIds).size, 5);
    await db.close();
  });

  test('includes groupName and accountLabel from joins', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db, 'acc1', 'MyAccount');
    await seedGroup(db, 'acc1', 'g1', 'MyGroup');
    await db.groups.enqueueHistoryJob('acc1', 'g1', 20);

    const { jobs }: Awaited<ReturnType<typeof db.groups.listHistoryJobsAdmin>> =
      await db.groups.listHistoryJobsAdmin({});
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].groupName, 'MyGroup');
    assert.equal(jobs[0].accountLabel, 'MyAccount');
    await db.close();
  });

  test('returns jobs ordered newest first', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db, 'acc1', 'g1');
    await seedGroup(db, 'acc1', 'g2', 'G2');
    const j1: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g1', 20);
    await failJob(db, 'acc1', j1.id, 'done');
    const j2: HistoryJobRecord = await db.groups.enqueueHistoryJob('acc1', 'g2', 20);

    const { jobs }: Awaited<ReturnType<typeof db.groups.listHistoryJobsAdmin>> =
      await db.groups.listHistoryJobsAdmin({});
    assert.equal(jobs[0].id, j2.id); // most recent first
    assert.equal(jobs[1].id, j1.id);
    await db.close();
  });
});
