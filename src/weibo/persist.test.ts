import { BOOTSTRAP_OWNER_ID } from '../db/ownership.js';
/**
 * Integration tests for weibo/persist.ts — shared message persistence helper.
 * Runs against an in-memory PostgreSQL-compatible database (same pattern as db.test.ts).
 *   npx tsx --test src/weibo/persist.test.ts
 */
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ChatDatabase } from '../db/index.js';
import { createTestDatabase } from '../db/testing.js';
import { persistBatch } from './persist.js';
import { normalizeMessage } from './normalizer.js';
import type { WeiboMessage } from '../weibo/api.js';
import { BoundedOperationalError } from '../utils/error-summary.js';
import { WEIBO_MEDIA_TYPES } from './message-types.js';
import { normalizeApiQuote } from './quote-tree.js';
import type { StoredMessage } from '../db/types.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

async function makeDb(): Promise<ChatDatabase> {
  return createTestDatabase();
}

function rawPool(db: ChatDatabase): {
  query: (
    text: string | { text: string },
    values?: unknown[],
  ) => Promise<{ rows: Array<Record<string, unknown>> }>;
} {
  return (
    db as unknown as {
      pool: {
        query: (
          text: string | { text: string },
          values?: unknown[],
        ) => Promise<{ rows: Array<Record<string, unknown>> }>;
      };
    }
  ).pool;
}

async function seedAccount(db: ChatDatabase, accountId = 'acc1'): Promise<void> {
  await db.accounts.upsertAccount({
    ownerUserId: BOOTSTRAP_OWNER_ID,
    accountId,
    profileDir: `/tmp/test-${accountId}`,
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

/** Minimal WeiboMessage stub sufficient for normalizeMessage to work. */
function rawMsg(
  id: number | string,
  time: number,
  uid: string,
  name: string,
  content: string,
  overrides: Partial<WeiboMessage> = {},
): WeiboMessage {
  return {
    id,
    time,
    from_uid: uid,
    from_user: { id: uid, screen_name: name },
    content,
    sub_type: 0,
    ...overrides,
  };
}

// ── Basic persistence ────────────────────────────────────────────────────────

describe('persistBatch', () => {
  test('saves messages and counts new inserts', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    const result: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [
      rawMsg('1', 1000, 'u1', 'Alice', 'hello'),
      rawMsg('2', 2000, 'u2', 'Bob', 'world'),
    ]);

    assert.equal(result.saved, 2);
    assert.equal(result.oldestMid, '1');
    assert.equal(result.newestMid, '2');
    assert.equal(result.lastMessageTime, 2000);
    await db.close();
  });

  test('upsert preserves idempotent semantics (duplicate call does not create duplicate rows)', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    // First pass
    await persistBatch(db, 'acc1', 'g1', [rawMsg('1', 1000, 'u1', 'Alice', 'a')]);

    // Second pass — same message ID, same data
    const second: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [
      rawMsg('1', 1000, 'u1', 'Alice', 'a'),
    ]);

    // Only one row should exist (upsert, not duplicate insert)
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].messageId, '1');
    assert.equal(second.saved, 0);
    assert.deepEqual([...second.savedMessageIds], []);

    await db.close();
  });

  test('volatile raw message metadata does not turn an unchanged message into a saved update', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const firstUser: { id: string; screen_name: string; followers_count: number; profile_image_url: string } =
      {
        id: 'u1',
        screen_name: 'Alice',
        followers_count: 1,
        profile_image_url: 'https://tvax.example/avatar.jpg?Expires=1&ssig=old',
      };
    const secondUser: {
      followers_count: number;
      profile_image_url: string;
      id: string;
      screen_name: string;
    } = {
      ...firstUser,
      followers_count: 2,
      profile_image_url: 'https://tvax.example/avatar.jpg?Expires=2&ssig=new',
    };

    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('1', 1000, 'u1', 'Alice', 'same', { from_user: firstUser }),
    ]);
    const second: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [
      rawMsg('1', 1000, 'u1', 'Alice', 'same', { from_user: secondUser }),
    ]);

    assert.equal(second.saved, 0);
    await db.close();
  });

  test('volatile user profile signatures do not rewrite an otherwise unchanged user row', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const firstUser: { id: string; screen_name: string; followers_count: number; profile_image_url: string } =
      {
        id: 'u1',
        screen_name: 'Alice',
        followers_count: 1,
        profile_image_url: 'https://tvax.example/avatar.jpg?Expires=1&ssig=old',
      };
    const secondUser: {
      profile_image_url: string;
      id: string;
      screen_name: string;
      followers_count: number;
    } = {
      ...firstUser,
      profile_image_url: 'https://tvax.example/avatar.jpg?Expires=2&ssig=new',
    };

    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('1', 1000, 'u1', 'Alice', 'same', { from_user: firstUser }),
    ]);
    await rawPool(db).query("UPDATE users SET updated_at = 123 WHERE account_id = 'acc1' AND uid = 'u1'");
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('1', 1000, 'u1', 'Alice', 'same', { from_user: secondUser }),
    ]);
    const result: { rows: Array<Record<string, unknown>> } = await rawPool(db).query(
      "SELECT updated_at FROM users WHERE account_id = 'acc1' AND uid = 'u1'",
    );

    assert.equal(Number(result.rows[0]?.updated_at), 123);
    await db.close();
  });

  test('a real avatar path change refreshes both the relational URL and user raw JSON', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const firstUrl = 'https://tvax.example/old-avatar.jpg?Expires=1&ssig=old' satisfies string;
    const secondUrl = 'https://tvax.example/new-avatar.jpg?Expires=2&ssig=new' satisfies string;

    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('1', 1000, 'u1', 'Alice', 'same', {
        from_user: { id: 'u1', screen_name: 'Alice', profile_image_url: firstUrl },
      }),
    ]);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('1', 1000, 'u1', 'Alice', 'same', {
        from_user: { id: 'u1', screen_name: 'Alice', profile_image_url: secondUrl },
      }),
    ]);
    const result: { rows: Array<Record<string, unknown>> } = await rawPool(db).query(
      "SELECT avatar_url, raw_json FROM users WHERE account_id = 'acc1' AND uid = 'u1'",
    );

    assert.equal(result.rows[0]?.avatar_url, secondUrl);
    assert.equal((result.rows[0]?.raw_json as Record<string, unknown>)?.profile_image_url, secondUrl);
    await db.close();
  });

  test('deduplicates sender upserts within one API page', async () => {
    let userUpserts: number = 0;
    const db: {
      messages: {
        upsertUser(): Promise<void>;
        upsertMessage(): Promise<{ changed: boolean; inserted: boolean }>;
        upsertAsset(): Promise<void>;
      };
    } = {
      messages: {
        async upsertUser() {
          userUpserts += 1;
        },
        async upsertMessage() {
          return { changed: false, inserted: false };
        },
        async upsertAsset() {},
      },
    };

    await persistBatch(db as never, 'acc1', 'g1', [
      rawMsg('1', 1000, 'u1', 'Alice', 'one'),
      rawMsg('2', 1001, 'u1', 'Alice', 'two'),
      rawMsg('3', 1002, 'u1', 'Alice', 'three'),
    ]);

    assert.equal(userUpserts, 1);
  });

  test('bounds database errors from user and asset writes', async () => {
    const rawDatabaseError: Error = new Error(
      'Failed query: insert into users ...\nparams: private-message-body',
    );
    const userDb: {
      messages: {
        upsertUser(): Promise<never>;
        upsertMessage(): Promise<{ changed: boolean; inserted: boolean }>;
        upsertAsset(): Promise<void>;
      };
    } = {
      messages: {
        async upsertUser() {
          throw rawDatabaseError;
        },
        async upsertMessage() {
          return { changed: false, inserted: false };
        },
        async upsertAsset() {},
      },
    };
    await assert.rejects(
      () => persistBatch(userDb as never, 'acc1', 'g1', [rawMsg('1', 1000, 'u1', 'Alice', 'hello')]),
      (error: unknown) =>
        error instanceof BoundedOperationalError &&
        /upsertUser failed/.test(error.message) &&
        !/private-message-body|insert into users/.test(error.message),
    );

    const assetDb: {
      messages: {
        upsertUser(): Promise<void>;
        upsertMessage(): Promise<{ changed: boolean; inserted: boolean }>;
        upsertAsset(): Promise<never>;
      };
    } = {
      messages: {
        async upsertUser() {},
        async upsertMessage() {
          return { changed: true, inserted: true };
        },
        async upsertAsset() {
          throw new Error('Failed query: insert asset\nparams: private-asset');
        },
      },
    };
    await assert.rejects(
      () =>
        persistBatch(assetDb as never, 'acc1', 'g1', [
          rawMsg('1', 1000, 'u1', 'Alice', 'https://example.com/asset.jpg'),
        ]),
      (error: unknown) =>
        error instanceof BoundedOperationalError &&
        /upsertAsset failed/.test(error.message) &&
        !/private-asset|insert asset/.test(error.message),
    );
  });

  test('upsert updates existing message content', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    await persistBatch(db, 'acc1', 'g1', [rawMsg('1', 1000, 'u1', 'Alice', 'original')]);
    await persistBatch(db, 'acc1', 'g1', [rawMsg('1', 1000, 'u1', 'Alice', 'revised')]);

    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].content, 'revised');

    await db.close();
  });

  test('updated fields count as new insert via upsert changes', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    await persistBatch(db, 'acc1', 'g1', [rawMsg('1', 1000, 'u1', 'Alice', 'hello')]);

    // Different content but same messageId — upsert updates, so changes > 0
    const result: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [
      rawMsg('1', 1000, 'u1', 'Alice', 'updated text'),
    ]);
    assert.equal(result.saved, 1);
    assert.deepEqual([...result.savedMessageIds], []);

    await db.close();
  });

  test('saves sender users from from_user', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    await persistBatch(db, 'acc1', 'g1', [rawMsg('5', 5000, 'u99', 'Charlie', 'hi')]);

    // User data lands in the `users` table — verify via message senderName resolution
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].senderUid, 'u99');
    assert.equal(msgs[0].senderName, 'Charlie');

    await db.close();
  });
});

describe('persistent user message stats', () => {
  test('increments once, excludes system/deleted rows, and follows sender/time changes', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('1', 1000, 'u1', 'Alice', 'one'),
      rawMsg('2', 2000, 'u1', 'Alice', 'two'),
      rawMsg('3', 3000, 'u2', 'Bob', 'three'),
    ]);
    await persistBatch(db, 'acc1', 'g1', [rawMsg('1', 1000, 'u1', 'Alice', 'one')]);
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: 'system',
      messageTime: 4000,
      senderUid: 'system',
      senderName: '系统',
      content: 'notice',
      isSystem: true,
      messageKind: 'system_notice',
      rawJson: {},
    });

    let stats: Awaited<ReturnType<typeof db.messages.getUserMessageStats>> =
      await db.messages.getUserMessageStats('acc1', 'g1');
    assert.deepEqual(
      stats.map((row) => [row.uid, row.msgCount, row.lastMessageTime]),
      [
        ['u1', 2, 2000],
        ['u2', 1, 3000],
      ],
    );

    await rawPool(db).query(`
      UPDATE messages
      SET sender_uid = 'u2', message_time = 4000
      WHERE account_id = 'acc1' AND group_id = 'g1' AND message_id = '1'
    `);
    stats = await db.messages.getUserMessageStats('acc1', 'g1');
    assert.deepEqual(
      stats.map((row) => [row.uid, row.msgCount, row.lastMessageTime]),
      [
        ['u2', 2, 4000],
        ['u1', 1, 2000],
      ],
    );

    await db.messages.deleteMessages('acc1', 'g1');
    assert.deepEqual(await db.messages.getUserMessageStats('acc1', 'g1'), []);
    await db.messages.restoreDeletedMessages({ accountId: 'acc1', groupId: 'g1' });
    stats = await db.messages.getUserMessageStats('acc1', 'g1');
    assert.deepEqual(
      stats.map((row) => [row.uid, row.msgCount]),
      [
        ['u2', 2],
        ['u1', 1],
      ],
    );
    await db.close();
  });

  test('returns more than two hundred senders when no page limit is requested', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await rawPool(db).query(`
      INSERT INTO user_message_stats (
        account_id, group_id, sender_uid, message_count, updated_at
      )
      SELECT 'acc1', 'g1', 'sender-' || value, 1, 0
      FROM generate_series(1, 201) AS value
    `);

    const stats: Awaited<ReturnType<typeof db.messages.getUserMessageStats>> =
      await db.messages.getUserMessageStats('acc1', 'g1');
    assert.equal(stats.length, 201);
    assert.equal((await db.messages.getUserMessageStats('acc1', 'g1', { limit: 10, offset: 10 })).length, 10);
    await db.close();
  });

  test('aggregates a sender across groups for account-wide stats', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db, 'acc1', 'g1');
    await seedGroup(db, 'acc1', 'g2');

    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('g1-shared', 1000, 'shared', 'Shared', 'one'),
      rawMsg('g1-other', 2000, 'other', 'Other', 'two'),
    ]);
    await persistBatch(db, 'acc1', 'g2', [
      rawMsg('g2-shared', 3000, 'shared', 'Shared', 'three'),
      rawMsg('g2-user', 4000, 'g2-user', 'Group Two User', 'four'),
    ]);

    const accountStats: Awaited<ReturnType<typeof db.messages.getUserMessageStats>> =
      await db.messages.getUserMessageStats('acc1');
    assert.deepEqual(
      accountStats.map((row) => [row.uid, row.msgCount, row.lastMessageTime]),
      [
        ['shared', 2, 3000],
        ['g2-user', 1, 4000],
        ['other', 1, 2000],
      ],
    );

    const groupStats: Awaited<ReturnType<typeof db.messages.getUserMessageStats>> =
      await db.messages.getUserMessageStats('acc1', 'g1');
    assert.deepEqual(
      groupStats.map((row) => [row.uid, row.msgCount, row.lastMessageTime]),
      [
        ['other', 1, 2000],
        ['shared', 1, 1000],
      ],
    );
    await db.close();
  });

  test('scopes sender-name fallback to the selected group', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db, 'acc1', 'g1');
    await seedGroup(db, 'acc1', 'g2');

    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: 'fallback-g1',
      messageTime: 1000,
      senderUid: 'same-user',
      senderName: 'Group One Name',
      content: 'one',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g2',
      messageId: 'fallback-g2',
      messageTime: 2000,
      senderUid: 'same-user',
      senderName: 'Group Two Name',
      content: 'two',
      rawJson: {},
    });

    const stats: Awaited<ReturnType<typeof db.messages.getUserMessageStats>> =
      await db.messages.getUserMessageStats('acc1', 'g1');
    assert.equal(stats[0]?.screenName, 'Group One Name');
    await db.close();
  });
});

describe('persistBatch quote linking', () => {
  test('installs indexed lookup paths for quote resolution', async () => {
    const db: ChatDatabase = await makeDb();
    try {
      const msgIndexes: { rows: Array<Record<string, unknown>> } = await rawPool(db).query(
        `SELECT indexname
         FROM pg_indexes
         WHERE schemaname = current_schema()
           AND tablename = 'messages'`,
      );
      const msgNames: Set<string> = new Set(msgIndexes.rows.map((row) => String(row.indexname)));

      assert.ok(msgNames.has('idx_messages_quote_text_search'));
      assert.ok(msgNames.has('idx_messages_content_search'));
      assert.ok(msgNames.has('idx_messages_legacy_quote_tail_search'));
      assert.equal(msgNames.has('idx_messages_unlinked_quote_content'), false);
      for (let depth: number = 0; depth <= 10; depth += 1) {
        assert.equal(msgNames.has(`idx_messages_quote_content_depth_${depth}_search`), false);
        assert.equal(msgNames.has(`idx_messages_quote_content_depth_${depth}_truncated_search`), false);
      }

      const refIndexes: { rows: Array<Record<string, unknown>> } = await rawPool(db).query(
        `SELECT indexname
         FROM pg_indexes
         WHERE schemaname = current_schema()
           AND tablename = 'unlinked_quote_refs'`,
      );
      const refNames: Set<string> = new Set(refIndexes.rows.map((row) => String(row.indexname)));
      assert.ok(refNames.has('unlinked_quote_refs_pk'));
      assert.ok(refNames.has('idx_unlinked_quote_refs_exact'));
      assert.ok(refNames.has('idx_unlinked_quote_refs_truncated'));
    } finally {
      await db.close();
    }
  });

  test('keeps quote candidate plans index-backed on a large history', async () => {
    const db: ChatDatabase = await makeDb();
    try {
      await seedAccount(db);
      await seedGroup(db);
      await rawPool(db).query(`
        INSERT INTO messages (account_id, group_id, message_id, message_time, content, quote, raw_json, inserted_at, updated_at)
        SELECT
          'acc1',
          'g1',
          'decoy-' || value,
          value,
          'decoy-' || value,
          CASE
            WHEN value % 2 = 0 THEN jsonb_build_object('quotedContent', 'decoy-q-' || value, 'text', 'r-' || value)
            ELSE jsonb_build_object('quotedContent', lpad(value::text, 6, '0') || '-decoy…', 'text', 'r-' || value)
          END,
          '{}'::jsonb,
          1,
          1
        FROM generate_series(1, 20000) AS series(value)
      `);
      await rawPool(db).query('ANALYZE messages');
      await rawPool(db).query('ANALYZE unlinked_quote_refs');

      const sourcePlan: { rows: Array<Record<string, unknown>> } = await rawPool(db).query(`
        EXPLAIN (COSTS OFF)
        SELECT message_id
        FROM messages
        WHERE account_id = 'acc1'
          AND group_id = 'g1'
          AND is_deleted = 0
          AND left(content, 256) = 'target text'
          AND content = 'target text'
        LIMIT 20
      `);
      const reversePlan: { rows: Array<Record<string, unknown>> } = await rawPool(db).query(`
        EXPLAIN (COSTS OFF)
        SELECT message_id
        FROM unlinked_quote_refs
        WHERE account_id = 'acc1'
          AND group_id = 'g1'
          AND NOT is_truncated
          AND quoted_prefix = 'target text'
        LIMIT 200
      `);
      const truncatedReversePlan: { rows: Array<Record<string, unknown>> } = await rawPool(db).query(`
        EXPLAIN (COSTS OFF)
        SELECT message_id
        FROM unlinked_quote_refs
        WHERE account_id = 'acc1'
          AND group_id = 'g1'
          AND is_truncated
          AND quoted_prefix IN ('t', 'ta', 'tar', 'targ', 'targe', 'target')
        LIMIT 200
      `);
      const sourcePlanText: string = sourcePlan.rows.map((row) => String(row['QUERY PLAN'])).join('\n');
      const reversePlanText: string = reversePlan.rows.map((row) => String(row['QUERY PLAN'])).join('\n');
      const truncatedReversePlanText: string = truncatedReversePlan.rows
        .map((row) => String(row['QUERY PLAN']))
        .join('\n');
      assert.match(sourcePlanText, /idx_messages_content_search/);
      assert.doesNotMatch(sourcePlanText, /Seq Scan on messages/);
      assert.match(reversePlanText, /idx_unlinked_quote_refs_exact/);
      assert.doesNotMatch(reversePlanText, /Seq Scan on unlinked_quote_refs/);
      assert.match(truncatedReversePlanText, /idx_unlinked_quote_refs_truncated/);
      assert.doesNotMatch(truncatedReversePlanText, /Seq Scan on unlinked_quote_refs/);
    } finally {
      await db.close();
    }
  });

  test('forward links a new quote to an existing message', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await persistBatch(db, 'acc1', 'g1', [rawMsg('100', 1000, 'alice', 'Alice', 'original')]);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('200', 2000, 'bob', 'Bob', '「original」\n- - - - - - - - - - - - - - -\nreply'),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const reply: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '200');
    const quote = reply?.quote as { messageId?: string; sender?: string } | undefined;
    assert.equal(quote?.messageId, '100');
    assert.equal(quote?.sender, 'Alice');
    await db.close();
  });

  test('a new repeated reply does not expand reverse resolution into earlier quote sources', async (t) => {
    const db: ChatDatabase = await makeDb();
    try {
      await seedAccount(db);
      await seedGroup(db);
      const sep = '\n- - - - - - - - - - - - - - -\n' satisfies string;
      const historicalSourceIds = new Set<string>();
      for (let i: number = 0; i < 24; i++) {
        const sourceId: string = String(100 + i * 2);
        historicalSourceIds.add(sourceId);
        await db.messages.upsertMessage({
          accountId: 'acc1',
          groupId: 'g1',
          messageId: sourceId,
          messageTime: 100 + i * 2,
          senderName: 'Old',
          content: 'renew',
          rawJson: {},
        });
        await db.messages.upsertMessage({
          accountId: 'acc1',
          groupId: 'g1',
          messageId: String(101 + i * 2),
          messageTime: 101 + i * 2,
          content: `「renew」${sep}old reply ${i}`,
          rawJson: {},
          quote: {
            sender: 'Old',
            text: `old reply ${i}`,
            quotedContent: 'renew',
            messageId: sourceId,
            nested: null,
          },
        });
      }
      await persistBatch(db, 'acc1', 'g1', [rawMsg('1000', 1000, 'alice', 'Alice', 'fresh original')]);
      // A later unresolved quote must still be linked when its source arrives.
      await db.messages.upsertMessage({
        accountId: 'acc1',
        groupId: 'g1',
        messageId: '3000',
        messageTime: 3000,
        content: `「@Latest:renew」${sep}later reply`,
        rawJson: {},
        quote: { sender: 'Latest', text: 'later reply', quotedContent: 'renew', nested: null },
      });

      // Observe database reads rather than coupling the test to private helpers.
      const selectedParameters: unknown[] = [];
      const pool: ReturnType<typeof rawPool> = rawPool(db);
      const query: (
        text: string | { text: string },
        values?: unknown[],
      ) => Promise<{ rows: Array<Record<string, unknown>> }> = pool.query.bind(pool);
      const reads = t.mock.method(
        pool,
        'query',
        async (statement: string | { text: string }, values?: unknown[]) => {
          const text: string = typeof statement === 'string' ? statement : statement.text;
          if (/^\s*select\b/iu.test(text)) selectedParameters.push(...(values ?? []));
          return query(statement, values);
        },
      ) satisfies { mock: { restore(): void } };
      await persistBatch(db, 'acc1', 'g1', [
        rawMsg('2000', 2000, 'latest', 'Latest', `「fresh original」${sep}renew`),
      ]);

      reads.mock.restore();
      assert.ok(selectedParameters.includes('2000'), 'the recorder must observe the new message lookup');
      assert.deepEqual(
        selectedParameters.filter((value) => typeof value === 'string' && historicalSourceIds.has(value)),
        [],
        'earlier replies cannot reference the new source and must not fan out into historical lookups',
      );
      const rows: Record<string, unknown>[] = await db.messages.listMessages({
        accountId: 'acc1',
        groupId: 'g1',
        limit: 100,
      });
      assert.equal(normalizeApiQuote(rows.find((row) => row.messageId === '3000')?.quote)?.messageId, '2000');
      assert.equal(normalizeApiQuote(rows.find((row) => row.messageId === '2000')?.quote)?.messageId, '1000');
    } finally {
      await db.close();
    }
  });

  test('links to the visible reply text when the quoted source is itself a quote', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg(
        '5255816578078281',
        1_768_590_000,
        '7533599423',
        '铜冰鉴43228',
        '「微博」\n- - - - - - - - - - - - - - -\n这个事情与TK问马云为什么在外滩说那些话的本质一样，因为贾就是那样的人',
      ),
    ]);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg(
        '5255825947109934',
        1_768_590_100,
        'reply-author',
        '回复者',
        '「这个事情与TK问马云为什么在外滩说那些话的本质一样，因为贾就是那样的人」\n- - - - - - - - - - - - - - -\n@铜冰鉴43228 90年代好大哥的感觉...',
      ),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const reply: Record<string, unknown> | undefined = rows.find(
      (row) => row.messageId === '5255825947109934',
    );
    const quote = reply?.quote as { messageId?: string; sender?: string } | undefined;
    assert.equal(quote?.messageId, '5255816578078281');
    assert.equal(quote?.sender, '铜冰鉴43228');
    await db.close();
  });

  test('inherits a quoted source message quote tree from its visible reply text', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await persistBatch(db, 'acc1', 'g1', [rawMsg('100', 1000, 'inner-author', '内层作者', '最初原文')]);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg(
        '200',
        2000,
        'source-author',
        '来源作者',
        '「最初原文」\n- - - - - - - - - - - - - - -\n来源作者的回复',
      ),
    ]);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg(
        '300',
        3000,
        'outer-author',
        '外层作者',
        '「来源作者的回复」\n- - - - - - - - - - - - - - -\n外层作者的回复',
      ),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const outer: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '300');
    const quote = outer?.quote as
      | {
          sender?: string;
          messageId?: string;
          nested?: {
            sender?: string;
            messageId?: string;
            text?: string;
            nested?: { text?: string } | null;
          } | null;
        }
      | undefined;
    assert.equal(quote?.sender, '来源作者');
    assert.equal(quote?.messageId, '200');
    assert.equal(quote?.nested?.sender, '内层作者');
    assert.equal(quote?.nested?.messageId, '100');
    assert.equal(quote?.nested?.text, '来源作者的回复');
    assert.equal(quote?.nested?.nested?.text, '最初原文');

    const recrawl: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [
      rawMsg(
        '300',
        3000,
        'outer-author',
        '外层作者',
        '「来源作者的回复」\n- - - - - - - - - - - - - - -\n外层作者的回复',
      ),
    ]);
    assert.equal(recrawl.saved, 0);
    await db.close();
  });

  test('resolves an outer quote after older quote sources arrive in one newest-first batch', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg(
        '300',
        3000,
        'outer-author',
        '外层作者',
        '「来源作者的回复」\n- - - - - - - - - - - - - - -\n外层作者的回复',
      ),
      rawMsg(
        '200',
        2000,
        'source-author',
        '来源作者',
        '「最初原文」\n- - - - - - - - - - - - - - -\n来源作者的回复',
      ),
      rawMsg('100', 1000, 'inner-author', '内层作者', '最初原文'),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const outer: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '300');
    const quote = outer?.quote as
      | {
          messageId?: string;
          nested?: {
            messageId?: string;
            nested?: { text?: string } | null;
          } | null;
        }
      | undefined;
    assert.equal(quote?.messageId, '200');
    assert.equal(quote?.nested?.messageId, '100');
    assert.equal(quote?.nested?.nested?.text, '最初原文');
    await db.close();
  });

  test('recovers a nested quote from a legacy source row without a quote column value', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await persistBatch(db, 'acc1', 'g1', [rawMsg('100', 1000, 'inner-author', '内层作者', '最初原文')]);
    const legacySource: StoredMessage = normalizeMessage(
      'acc1',
      'g1',
      rawMsg(
        '200',
        2000,
        'source-author',
        '来源作者',
        '「最初原文」\n- - - - - - - - - - - - - - -\n来源作者的回复',
      ),
    ).message;
    await db.messages.upsertMessage({ ...legacySource, quote: null });
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg(
        '300',
        3000,
        'outer-author',
        '外层作者',
        '「来源作者的回复」\n- - - - - - - - - - - - - - -\n外层作者的回复',
      ),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const outer: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '300');
    const quote = outer?.quote as
      | {
          messageId?: string;
          nested?: { messageId?: string } | null;
        }
      | undefined;
    assert.equal(quote?.messageId, '200');
    assert.equal(quote?.nested?.messageId, '100');
    await db.close();
  });

  test('reconstructs the reported Weibo quote chain from visible reply text', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const innermostText =
      '现在不爬山路了，但得去健身房，以后也有健脑房，不然大概率大部分人类越来越傻，科幻成真了。' satisfies string;
    const middleText =
      '@茴字的1970种写法 想起皮克斯的《机器人总动员》成年人类是圆圆的婴儿形态，每天躺着吃吃喝喝看虚拟视频，完全丧失了身体的行动力和大脑的思考能力，由机器人统治' satisfies string;
    const sourceVisibleText =
      '@endlessummerr- 如果人没有价值，为什么会给你吃饱\n就比如你都没用了，为啥给你工作给你钱？' satisfies string;
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg(
        '5339789886489154',
        1788588580,
        '7741759157',
        '懒大王0916',
        `「${sourceVisibleText}」\n- - - - - - - - - - - - - - -\n@某翀要修生养息 现在～80%的人都没什么用，为什么养人呢？如果未来是ai主导世界，为了节省算力和能源，圈养人类去完成一些任务不是很划算？`,
      ),
      rawMsg(
        '5339759262043538',
        1788581279,
        '1885856153',
        '某翀要修生养息',
        `「「${innermostText}」\n- - - - - - - - - - - - - - -\n${middleText}」\n- - - - - - - - - - - - - - -\n${sourceVisibleText}`,
      ),
      rawMsg(
        '5339753136259223',
        1788580500,
        'endless',
        'endlessummerr-',
        `「${innermostText}」\n- - - - - - - - - - - - - - -\n${middleText}`,
      ),
      rawMsg('5339744030163769', 1788580000, 'hui', '茴字的1970种写法', innermostText),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const outer: Record<string, unknown> | undefined = rows.find(
      (row) => row.messageId === '5339789886489154',
    );
    const quote = outer?.quote as
      | {
          sender?: string;
          messageId?: string;
          nested?: {
            sender?: string;
            messageId?: string;
            text?: string;
            nested?: {
              sender?: string;
              messageId?: string;
              text?: string;
              nested?: { text?: string } | null;
            } | null;
          } | null;
        }
      | undefined;
    assert.equal(quote?.sender, '某翀要修生养息');
    assert.equal(quote?.messageId, '5339759262043538');
    assert.equal(quote?.nested?.sender, 'endlessummerr-');
    assert.equal(quote?.nested?.messageId, '5339753136259223');
    assert.equal(quote?.nested?.text, sourceVisibleText);
    assert.equal(quote?.nested?.nested?.sender, '茴字的1970种写法');
    assert.equal(quote?.nested?.nested?.messageId, '5339744030163769');
    assert.equal(quote?.nested?.nested?.text, middleText);
    assert.equal(quote?.nested?.nested?.nested?.text, innermostText);
    await db.close();
  });

  test('repairs an existing unlinked quote when the same historical message is crawled again', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const sourceContent =
      '「微博」\n- - - - - - - - - - - - - - -\n@古拉TE 我靠，你吃不下怎么不打电话叫我吃' satisfies string;
    const quoteContent =
      '「@古拉TE 我靠，你吃不下怎么不打电话叫我吃」\n- - - - - - - - - - - - - - -\n@小大饼 怕你心疼路费' satisfies string;
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('5329372853833261', 1000, 'source', '古拉TE', sourceContent),
    ]);

    // Simulate a row written before quote resolution was available. The source
    // already exists, but this direct upsert intentionally bypasses the batch
    // resolver and leaves the quote tree without a messageId.
    await db.messages.upsertMessage(
      normalizeMessage('acc1', 'g1', rawMsg('5329373655474464', 2000, 'reply', '小大饼', quoteContent))
        .message,
    );
    const before: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    assert.equal(
      (
        before.find((row) => row.messageId === '5329373655474464')?.quote as
          | { messageId?: string }
          | undefined
      )?.messageId,
      undefined,
    );

    await persistBatch(db, 'acc1', 'g1', [rawMsg('5329373655474464', 2000, 'reply', '小大饼', quoteContent)]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const quote = rows.find((row) => row.messageId === '5329373655474464')?.quote as
      | {
          messageId?: string;
          sender?: string;
        }
      | undefined;
    assert.equal(quote?.messageId, '5329372853833261');
    assert.equal(quote?.sender, '古拉TE');
    await db.close();
  });

  test('resolves sender names and source IDs at every nested quote level', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const innerContent = '这是最里层的原文' satisfies string;
    const middleContent: '「这是最里层的原文」\n- - - - - - - - - - - - - - -\n中间回复' = `「${innerContent}」\n- - - - - - - - - - - - - - -\n中间回复`;

    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('100', 1000, '1823418263', '春天小羚羊', innerContent),
      rawMsg('200', 2000, 'middle', '中间昵称', middleContent),
      rawMsg(
        '300',
        3000,
        'outer',
        '外层昵称',
        `「${middleContent}」\n- - - - - - - - - - - - - - -\n最外层回复`,
      ),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const outer: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '300');
    const quote = outer?.quote as
      | {
          messageId?: string;
          sender?: string;
          nested?: { messageId?: string; sender?: string } | null;
        }
      | undefined;
    assert.equal(quote?.messageId, '200');
    assert.equal(quote?.sender, '中间昵称');
    assert.equal(quote?.nested?.messageId, '100');
    assert.equal(quote?.nested?.sender, '春天小羚羊');
    await db.close();
  });

  test('reverse links an existing quote when older history arrives later', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('200', 2000, 'bob', 'Bob', '「@Alice:original」\n- - - - - - - - - - - - - - -\nreply'),
    ]);
    await persistBatch(db, 'acc1', 'g1', [rawMsg('100', 1000, 'alice', 'Alice', 'original')]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const reply: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '200');
    assert.equal((reply?.quote as { messageId?: string } | undefined)?.messageId, '100');
    await db.close();
  });

  test('links a uniquely matching quote even when its embedded sender is stale', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('source-renamed', 1000, 'source-uid', '当前昵称', '唯一的历史原文'),
    ]);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg(
        'reply-renamed',
        2000,
        'reply-uid',
        '回复者',
        '「@历史昵称:唯一的历史原文」\n- - - - - - - - - - - - - - -\n回复内容',
      ),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const quote = rows.find((row) => row.messageId === 'reply-renamed')?.quote as
      | {
          messageId?: string;
          sender?: string;
        }
      | undefined;
    assert.equal(quote?.messageId, 'source-renamed');
    assert.equal(quote?.sender, '历史昵称');
    await db.close();
  });

  test('repairs a quote when an existing source is later filled with text and sender', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const quoted: string =
      '「孕妇款复合维生素比较少出大力出奇迹的款。」\n' +
      '- - - - - - - - - - - - - - -\n' +
      '@茴字的1970种写法 我也发现了，可能给孕妇吃的，制造的时候规矩很多。';

    // The reply can be crawled before the historical source is complete. The
    // first source row has neither usable text nor a profile nickname.
    await persistBatch(db, 'acc1', 'g1', [rawMsg('200', 2000, 'reply', 'o0李筱楼0o', quoted)]);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('100', 1000, 'source', '', '', { from_user: { id: 'source' } }),
    ]);

    // A later history page fills the body on the same message instead of
    // inserting a new row. This must still trigger reverse quote resolution.
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('100', 1000, 'source', '', '孕妇款复合维生素比较少出大力出奇迹的款。', {
        from_user: { id: 'source' },
      }),
    ]);

    let rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    let quote = rows.find((row) => row.messageId === '200')?.quote as
      | { messageId?: string; sender?: string }
      | undefined;
    assert.equal(quote?.messageId, '100');
    assert.equal(quote?.sender, null);

    // The profile nickname can arrive in a subsequent update too. The same
    // changed-source reverse pass must fill the sender without a new insert.
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('100', 1000, 'source', '茴字的1970种写法', '孕妇款复合维生素比较少出大力出奇迹的款。'),
    ]);

    rows = await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 });
    quote = rows.find((row) => row.messageId === '200')?.quote as
      | { messageId?: string; sender?: string }
      | undefined;
    assert.equal(quote?.messageId, '100');
    assert.equal(quote?.sender, '茴字的1970种写法');
    await db.close();
  });

  test('reverse-links nested quote senders when historical sources arrive one level at a time', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const innerContent = '历史最里层' satisfies string;
    const middleContent: '「历史最里层」\n- - - - - - - - - - - - - - -\n历史中间层' = `「${innerContent}」\n- - - - - - - - - - - - - - -\n历史中间层`;

    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('300', 3000, 'outer', '外层', `「${middleContent}」\n- - - - - - - - - - - - - - -\n外层回复`),
    ]);
    await persistBatch(db, 'acc1', 'g1', [rawMsg('200', 2000, 'middle', '中间', middleContent)]);
    await persistBatch(db, 'acc1', 'g1', [rawMsg('100', 1000, 'inner', '春天小羚羊', innerContent)]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const outer: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '300');
    const quote = outer?.quote as
      | {
          messageId?: string;
          sender?: string;
          nested?: { messageId?: string; sender?: string } | null;
        }
      | undefined;
    assert.equal(quote?.messageId, '200');
    assert.equal(quote?.sender, '中间');
    assert.equal(quote?.nested?.messageId, '100');
    assert.equal(quote?.nested?.sender, '春天小羚羊');
    await db.close();
  });

  test('reverse-links a quote against the visible text of a historical quoted source', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('300', 3000, 'outer', '外层', '「可见回复」\n- - - - - - - - - - - - - - -\n再次回复'),
    ]);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg(
        '200',
        2000,
        'source',
        '春天小羚羊',
        '「被引用的旧原文」\n- - - - - - - - - - - - - - -\n可见回复',
      ),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const outer: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '300');
    const quote = outer?.quote as { messageId?: string; sender?: string } | undefined;
    assert.equal(quote?.messageId, '200');
    assert.equal(quote?.sender, '春天小羚羊');
    await db.close();
  });

  test('uses the canonical user nickname when the source message row has no sender name', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await db.messages.upsertUser({
      accountId: 'acc1',
      uid: 'alice',
      screenName: 'Alice',
      rawJson: { id: 'alice', screen_name: 'Alice' },
    });
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('100', 1000, 'alice', 'ignored by the override', 'original', { from_user: { id: 'alice' } }),
    ]);
    await rawPool(db).query(
      `UPDATE messages SET sender_name = ''
       WHERE account_id = 'acc1' AND group_id = 'g1' AND message_id = '100'`,
    );
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('200', 2000, 'bob', 'Bob', '「original」\n- - - - - - - - - - - - - - -\nreply'),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    assert.equal(rows.find((row) => row.messageId === '100')?.senderName, 'Alice');
    const reply: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '200');
    const quote = reply?.quote as { messageId?: string; sender?: string } | undefined;
    assert.equal(quote?.messageId, '100');
    assert.equal(quote?.sender, 'Alice');
    await db.close();
  });

  test('keeps the source UID available when a quoted sender has no profile name', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('100', 1000, '6185659466', '', '现在加密货币也不在去中心化了', {
        from_user: { id: '6185659466' },
      }),
    ]);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg(
        '200',
        2000,
        '1401527553',
        'tombkeeper',
        '「现在加密货币也不在去中心化了」\n' +
          '- - - - - - - - - - - - - - -\n' +
          '@狮子君2024 所以说暴力机器不会允许“共识”来夺自己的权啊。',
      ),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const quote = rows.find((row) => row.messageId === '200')?.quote as
      | {
          messageId?: string;
          sender?: string | null;
          senderUid?: string | null;
        }
      | undefined;
    assert.equal(quote?.messageId, '100');
    assert.equal(quote?.sender, null);
    assert.equal(quote?.senderUid, '6185659466');

    // Re-crawling the same envelope must not discard the fallback identity
    // while the source profile is still unavailable.
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg(
        '200',
        2000,
        '1401527553',
        'tombkeeper',
        '「现在加密货币也不在去中心化了」\n' +
          '- - - - - - - - - - - - - - -\n' +
          '@狮子君2024 所以说暴力机器不会允许“共识”来夺自己的权啊。',
      ),
    ]);
    const recrawled = (await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 })).find(
      (row) => row.messageId === '200',
    )?.quote as
      | {
          senderUid?: string | null;
        }
      | undefined;
    assert.equal(recrawled?.senderUid, '6185659466');

    // Once a later crawl supplies the profile nickname, it should enrich the
    // same quote without losing the stable UID fallback.
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('100', 1000, '6185659466', '狮子君2024', '现在加密货币也不在去中心化了'),
    ]);
    const enriched = (await db.messages.listMessages({ accountId: 'acc1', groupId: 'g1', limit: 10 })).find(
      (row) => row.messageId === '200',
    )?.quote as
      | {
          sender?: string | null;
          senderUid?: string | null;
        }
      | undefined;
    assert.equal(enriched?.sender, '狮子君2024');
    assert.equal(enriched?.senderUid, '6185659466');
    await db.close();
  });

  test('matches an explicit quote sender against the canonical user nickname', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await db.messages.upsertUser({
      accountId: 'acc1',
      uid: 'alice',
      screenName: 'Alice',
      rawJson: { id: 'alice', screen_name: 'Alice' },
    });
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('100', 1000, 'alice', 'ignored by the override', 'original', { from_user: { id: 'alice' } }),
    ]);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('200', 2000, 'bob', 'Bob', '「@Alice:original」\n- - - - - - - - - - - - - - -\nreply'),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const reply: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '200');
    const quote = reply?.quote as { messageId?: string; sender?: string } | undefined;
    assert.equal(quote?.messageId, '100');
    assert.equal(quote?.sender, 'Alice');
    await db.close();
  });

  test('does not create a navigable link to a deleted source message', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await persistBatch(db, 'acc1', 'g1', [rawMsg('100', 1000, 'alice', 'Alice', 'original')]);
    await rawPool(db).query(
      `UPDATE messages SET is_deleted = 1 WHERE account_id = 'acc1' AND group_id = 'g1' AND message_id = '100'`,
    );
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('200', 2000, 'bob', 'Bob', '「@Alice:original」\n- - - - - - - - - - - - - - -\nreply'),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const reply: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '200');
    assert.equal((reply?.quote as { messageId?: string } | undefined)?.messageId, undefined);
    await db.close();
  });

  test('removes a stale link when an already-linked source is deleted', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const quoted = '「@Alice:original」\n- - - - - - - - - - - - - - -\nreply' satisfies string;
    await persistBatch(db, 'acc1', 'g1', [rawMsg('100', 1000, 'alice', 'Alice', 'original')]);
    await persistBatch(db, 'acc1', 'g1', [rawMsg('200', 2000, 'bob', 'Bob', quoted)]);
    await rawPool(db).query(
      `UPDATE messages SET is_deleted = 1
       WHERE account_id = 'acc1' AND group_id = 'g1' AND message_id = '100'`,
    );

    await persistBatch(db, 'acc1', 'g1', [rawMsg('200', 2000, 'bob', 'Bob', quoted)]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const reply: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '200');
    assert.equal((reply?.quote as { messageId?: string } | undefined)?.messageId, undefined);
    await db.close();
  });

  test('removes a source link that points to a later message', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const quoted = '「@Alice:later source」\n- - - - - - - - - - - - - - -\nreply' satisfies string;
    await persistBatch(db, 'acc1', 'g1', [rawMsg('300', 3000, 'alice', 'Alice', 'later source')]);
    await persistBatch(db, 'acc1', 'g1', [rawMsg('200', 2000, 'bob', 'Bob', quoted)]);
    await rawPool(db).query(
      `UPDATE messages SET quote = jsonb_set(quote, '{messageId}', to_jsonb('300'::text))
       WHERE account_id = 'acc1' AND group_id = 'g1' AND message_id = '200'`,
    );

    await persistBatch(db, 'acc1', 'g1', [rawMsg('200', 2000, 'bob', 'Bob', quoted)]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const reply: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '200');
    assert.equal((reply?.quote as { messageId?: string } | undefined)?.messageId, undefined);
    await db.close();
  });

  test('reverse-links an explicitly truncated quote when the source arrives from history later', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('200', 2000, 'bob', 'Bob', '「@Alice:original…」\n- - - - - - - - - - - - - - -\nreply'),
    ]);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('100', 1000, 'alice', 'Alice', 'original with more historical text'),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const reply: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '200');
    assert.equal((reply?.quote as { messageId?: string } | undefined)?.messageId, '100');
    await db.close();
  });

  test('reverse-links a truncated quote whose retained prefix is one character', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('200', 2000, 'bob', 'Bob', '「@Alice:a…」\n- - - - - - - - - - - - - - -\nreply'),
    ]);
    await persistBatch(db, 'acc1', 'g1', [rawMsg('100', 1000, 'alice', 'Alice', 'abc')]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const reply: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '200');
    assert.equal((reply?.quote as { messageId?: string } | undefined)?.messageId, '100');
    await db.close();
  });

  test('same-second quote links to the preceding message ID', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('100', 1000, 'alice', 'Alice', 'same second'),
      rawMsg('200', 1000, 'bob', 'Bob', '「@Alice:same second」\n- - - - - - - - - - - - - - -\nreply'),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const reply: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '200');
    assert.equal((reply?.quote as { messageId?: string } | undefined)?.messageId, '100');
    await db.close();
  });

  test('duplicate text uses the quoted sender and nearest preceding message', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('100', 1000, 'alice', 'Alice', '好的'),
      rawMsg('110', 1100, 'carol', 'Carol', '好的'),
      rawMsg('120', 1200, 'alice', 'Alice', '好的'),
      rawMsg('200', 2000, 'bob', 'Bob', '「@Alice:好的」\n- - - - - - - - - - - - - - -\nreply'),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const reply: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '200');
    assert.equal((reply?.quote as { messageId?: string } | undefined)?.messageId, '120');
    await db.close();
  });

  test('repairs a persisted quote id when the saved source no longer matches sender', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const quoted = '「@Alice:好的」\n- - - - - - - - - - - - - - -\nreply' satisfies string;
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('100', 1000, 'alice', 'Alice', '好的'),
      rawMsg('110', 1100, 'bob', 'Bob', '好的'),
      rawMsg('200', 2000, 'reply', 'Reply', quoted),
    ]);

    // Simulate a historical crawl that persisted the wrong duplicate source.
    // The quote text and explicit sender still identify message 100.
    await rawPool(db).query(
      `UPDATE messages SET quote = jsonb_set(quote, '{messageId}', to_jsonb('110'::text))
       WHERE account_id = 'acc1' AND group_id = 'g1' AND message_id = '200'`,
    );

    await persistBatch(db, 'acc1', 'g1', [rawMsg('200', 2000, 'reply', 'Reply', quoted)]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const quote = rows.find((row) => row.messageId === '200')?.quote as { messageId?: string } | undefined;
    assert.equal(quote?.messageId, '100');
    await db.close();
  });

  test('re-canonicalizes a linked quote to the nearest duplicate source', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const quoted = '「@Alice:好的」\n- - - - - - - - - - - - - - -\nreply' satisfies string;
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('100', 1000, 'alice', 'Alice', '好的'),
      rawMsg('110', 1100, 'alice', 'Alice', '好的'),
      rawMsg('200', 2000, 'reply', 'Reply', quoted),
    ]);

    // Keep the same sender on both duplicates so content/sender validation
    // alone cannot distinguish the stale link.
    await rawPool(db).query(
      `UPDATE messages SET quote = jsonb_set(quote, '{messageId}', to_jsonb('100'::text))
       WHERE account_id = 'acc1' AND group_id = 'g1' AND message_id = '200'`,
    );

    await persistBatch(db, 'acc1', 'g1', [rawMsg('200', 2000, 'reply', 'Reply', quoted)]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const quote = rows.find((row) => row.messageId === '200')?.quote as { messageId?: string } | undefined;
    assert.equal(quote?.messageId, '110');
    await db.close();
  });

  test('does not force media placeholders to match media or literal-text messages', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const cases: (
      | { placeholder: string; mediaType: 1 }
      | { placeholder: string; mediaType: 9 }
      | { placeholder: string; mediaType: 15 }
      | { placeholder: string; mediaType: 14 }
    )[] = [
      { placeholder: '图片', mediaType: WEIBO_MEDIA_TYPES.IMAGE },
      { placeholder: '表情', mediaType: WEIBO_MEDIA_TYPES.EMOTICON_CARD },
      { placeholder: '动画表情', mediaType: WEIBO_MEDIA_TYPES.ANIMATED_EMOJI },
      { placeholder: '微博', mediaType: WEIBO_MEDIA_TYPES.WEIBO_STATUS },
    ];
    let id: number = 100;
    for (const item of cases) {
      await persistBatch(db, 'acc1', 'g1', [
        rawMsg(String(id), id, 'literal', 'Literal', item.placeholder),
        rawMsg(String(id + 10), id + 10, 'media', 'Media', `media-${item.placeholder}`, {
          media_type: item.mediaType,
        }),
        rawMsg(
          String(id + 20),
          id + 20,
          'reply',
          'Reply',
          `「${item.placeholder}」\n- - - - - - - - - - - - - - -\nreply`,
        ),
      ]);
      id += 100;
    }

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const replies: Record<string, unknown>[] = rows.filter((row) => row.senderName === 'Reply');
    assert.equal(replies.length, cases.length);
    for (const reply of replies) {
      assert.equal((reply.quote as { messageId?: string } | undefined)?.messageId, undefined);
    }
    await db.close();
  });

  test('does not reverse-link a media placeholder when media arrives later', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('200', 2000, 'dream', '梦星河200602', '「图片」\n- - - - - - - - - - - - - - -\n这张图不错'),
    ]);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('180', 1800, 'hui', '茴字的1970种写法', 'image-source', { media_type: WEIBO_MEDIA_TYPES.IMAGE }),
    ]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const reply: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '200');
    assert.equal((reply?.quote as { messageId?: string } | undefined)?.messageId, undefined);
    await db.close();
  });

  test('clears a stale source link from a media placeholder on recrawl', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const quoted = '「微博」\n- - - - - - - - - - - - - - -\n继续聊天' satisfies string;
    await persistBatch(db, 'acc1', 'g1', [rawMsg('200', 2000, 'bob', 'Bob', quoted)]);
    await rawPool(db).query(
      `UPDATE messages SET quote = jsonb_set(quote, '{messageId}', to_jsonb('100'::text))
       WHERE account_id = 'acc1' AND group_id = 'g1' AND message_id = '200'`,
    );

    await persistBatch(db, 'acc1', 'g1', [rawMsg('200', 2000, 'bob', 'Bob', quoted)]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const reply: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '200');
    assert.equal((reply?.quote as { messageId?: string } | undefined)?.messageId, undefined);
    await db.close();
  });

  test('recrawling a linked quote preserves messageId and remains unchanged', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    const quoted: WeiboMessage = rawMsg(
      '200',
      2000,
      'bob',
      'Bob',
      '「@Alice:original」\n- - - - - - - - - - - - - - -\nreply',
    );
    await persistBatch(db, 'acc1', 'g1', [rawMsg('100', 1000, 'alice', 'Alice', 'original')]);
    await persistBatch(db, 'acc1', 'g1', [quoted]);
    const recrawl: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [quoted]);

    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    const reply: Record<string, unknown> | undefined = rows.find((row) => row.messageId === '200');
    assert.equal(recrawl.saved, 0);
    assert.equal((reply?.quote as { messageId?: string } | undefined)?.messageId, '100');
    await db.close();
  });

  test('source sender fallback does not replace an explicit quote sender', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);
    await persistBatch(db, 'acc1', 'g1', [rawMsg('100', 1000, 'alice', 'Alice', 'original')]);
    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('200', 2000, 'bob', 'Bob', '「@Alice Alias:original」\n- - - - - - - - - - - - - - -\nreply'),
    ]);

    const pool: ReturnType<typeof rawPool> = rawPool(db);
    const row: Awaited<ReturnType<typeof pool.query>> = await pool.query(
      `SELECT quote FROM messages WHERE account_id='acc1' AND group_id='g1' AND message_id='200'`,
    );
    assert.equal((row.rows[0]?.quote as { sender?: string } | undefined)?.sender, 'Alice Alias');
    await db.close();
  });
});

describe('group persistence idempotency', () => {
  test('re-syncing an unchanged contact group does not rewrite its row', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await db.groups.upsertGroup('acc1', 'g1', 'Group', { id: 'g1', type: 2 }, false);
    await rawPool(db).query(
      "UPDATE groups SET updated_at = 123 WHERE account_id = 'acc1' AND group_id = 'g1'",
    );

    await db.groups.upsertGroup('acc1', 'g1', 'Group', { id: 'g1', type: 2 }, false);
    const result: { rows: Array<Record<string, unknown>> } = await rawPool(db).query(
      "SELECT updated_at FROM groups WHERE account_id = 'acc1' AND group_id = 'g1'",
    );

    assert.equal(Number(result.rows[0]?.updated_at), 123);
    await db.close();
  });

  test('volatile contact counters do not rewrite a group but meaningful metadata still does', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await db.groups.upsertGroup(
      'acc1',
      'g1',
      'Group',
      {
        id: 'g1',
        type: 2,
        member_count: 10,
        lastChangeTime: 1,
        online_status: 0,
        position: 0,
      },
      false,
    );
    await rawPool(db).query(
      "UPDATE groups SET updated_at = 123 WHERE account_id = 'acc1' AND group_id = 'g1'",
    );

    await db.groups.upsertGroup(
      'acc1',
      'g1',
      'Group',
      {
        id: 'g1',
        type: 2,
        member_count: 10,
        lastChangeTime: 2,
        online_status: 1,
        position: 5,
      },
      false,
    );
    let result: { rows: Array<Record<string, unknown>> } = await rawPool(db).query(
      "SELECT updated_at, raw_json FROM groups WHERE account_id = 'acc1' AND group_id = 'g1'",
    );
    assert.equal(Number(result.rows[0]?.updated_at), 123);
    assert.equal((result.rows[0]?.raw_json as Record<string, unknown>)?.lastChangeTime, 1);

    await db.groups.upsertGroup(
      'acc1',
      'g1',
      'Group',
      {
        id: 'g1',
        type: 2,
        member_count: 11,
        lastChangeTime: 3,
        online_status: 1,
        position: 5,
      },
      false,
    );
    result = await rawPool(db).query(
      "SELECT updated_at, raw_json FROM groups WHERE account_id = 'acc1' AND group_id = 'g1'",
    );
    assert.notEqual(Number(result.rows[0]?.updated_at), 123);
    assert.equal((result.rows[0]?.raw_json as Record<string, unknown>)?.member_count, 11);
    await db.close();
  });
});

// ── ID aggregation ───────────────────────────────────────────────────────────

describe('persistBatch ID aggregation', () => {
  test('oldestMid and newestMid with 3 messages', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    const result: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [
      rawMsg('300', 3000, 'u', 'X', 'c'),
      rawMsg('100', 1000, 'u', 'X', 'a'),
      rawMsg('500', 5000, 'u', 'X', 'e'),
    ]);

    assert.equal(result.oldestMid, '100');
    assert.equal(result.newestMid, '500');
    assert.equal(result.lastMessageTime, 5000);
    await db.close();
  });

  test('single message: oldest == newest', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    const result: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [
      rawMsg('42', 4200, 'u1', 'Alice', 'solo'),
    ]);

    assert.equal(result.oldestMid, '42');
    assert.equal(result.newestMid, '42');
    assert.equal(result.lastMessageTime, 4200);
    await db.close();
  });

  test('IDs with mixed numeric and string types', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    const result: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [
      rawMsg(300, 3000, 'u1', 'X', 'x'),
      rawMsg('100', 1000, 'u2', 'Y', 'y'),
    ]);

    assert.equal(result.oldestMid, '100');
    assert.equal(result.newestMid, '300');
    await db.close();
  });
});

// ── fidOwners ────────────────────────────────────────────────────────────────

describe('persistBatch fidOwners', () => {
  test('collects unique legacy filename emojis for durable capture', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    const result: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [
      rawMsg('emoji-1', 1000, 'u1', 'Alice', 'before [/ee9092.png] after [/ee9092.png]'),
      rawMsg('emoji-2', 2000, 'u2', 'Bob', '[/custom_org.gif]'),
    ]);

    assert.deepEqual([...result.emojiFilenames], ['ee9092.png', 'custom_org.gif']);
    await db.close();
  });

  test('collects fids with message IDs', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    const result: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [
      rawMsg('1', 1000, 'u1', 'Alice', 'with file', { fids: ['fid_abc', 'fid_xyz'] }),
      rawMsg('2', 2000, 'u2', 'Bob', 'no files'),
      rawMsg('3', 3000, 'u1', 'Alice', 'another file', { fids: ['fid_abc'] }),
    ]);

    assert.equal(result.fidOwners.size, 2);

    const abcOwners: Set<string> | undefined = result.fidOwners.get('fid_abc');
    assert.ok(abcOwners);
    assert.equal(abcOwners!.size, 2);
    assert.ok(abcOwners!.has('1'));
    assert.ok(abcOwners!.has('3'));

    const xyzOwners: Set<string> | undefined = result.fidOwners.get('fid_xyz');
    assert.ok(xyzOwners);
    assert.equal(xyzOwners!.size, 1);
    assert.ok(xyzOwners!.has('1'));

    await db.close();
  });

  test('empty fids array (no files)', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    const result: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [
      rawMsg('1', 1000, 'u1', 'Alice', 'plain text'),
      rawMsg('2', 2000, 'u2', 'Bob', 'also plain'),
    ]);

    assert.equal(result.fidOwners.size, 0);
    await db.close();
  });

  test('fidOwner map is empty when fids array is missing', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    const result: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [
      rawMsg('1', 1000, 'u1', 'Alice', 'no fids at all'), // no fids key
    ]);

    assert.equal(result.fidOwners.size, 0);
    await db.close();
  });
});

// ── Edge cases ───────────────────────────────────────────────────────────────

describe('persistBatch edge cases', () => {
  test('empty batch returns 0 saved', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    const result: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', []);

    assert.equal(result.saved, 0);
    assert.equal(result.oldestMid, undefined);
    assert.equal(result.newestMid, undefined);
    assert.equal(result.lastMessageTime, undefined);
    assert.equal(result.fidOwners.size, 0);
    await db.close();
  });

  test('messages with no senderUid still save', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    const msg: WeiboMessage = {
      id: '77',
      time: 7700,
      content: 'no sender',
      sub_type: 0,
    };

    const result: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [msg]);
    assert.equal(result.saved, 1);
    assert.equal(result.oldestMid, '77');

    // Verify the message actually landed in the DB
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].messageId, '77');
    assert.equal(msgs[0].content, 'no sender');

    await db.close();
  });

  test('handles system messages (sub_type=101)', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    const sysMsg: WeiboMessage = {
      id: '99',
      time: 9900,
      from_uid: '5394206608',
      from_user: { id: '5394206608', screen_name: '粉丝群', profile_url: 'fansgroups' },
      content: '谨防诈骗信息',
      sub_type: 101,
    };

    const result: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [sysMsg]);
    assert.equal(result.saved, 1);

    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].messageKind, 'system_notice');
    assert.equal(Number(msgs[0].isSystem), 1);

    await db.close();
  });

  test('message classification: regular user message is not system', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    const result: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [
      rawMsg('1', 1000, 'u1', 'Alice', 'normal message'),
    ]);

    assert.equal(result.saved, 1);
    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    assert.equal(msgs[0].messageKind, 'user_message');
    assert.equal(Number(msgs[0].isSystem), 0);

    await db.close();
  });

  test('mixed batch: system + user messages in one pass', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    const result: Awaited<ReturnType<typeof persistBatch>> = await persistBatch(db, 'acc1', 'g1', [
      rawMsg('1', 1000, 'u1', 'Alice', 'chat'),
      {
        id: '2',
        time: 2000,
        from_uid: '5394206608',
        from_user: { id: '5394206608', screen_name: '粉丝群', profile_url: 'fansgroups' },
        content: '谨防诈骗',
        sub_type: 101,
      },
    ]);

    // Both should save — system notice is not filtered out, just tagged
    assert.equal(result.saved, 2);

    await db.close();
  });
});

// ── Regression: verify DB is not corrupted ──────────────────────────────────

describe('persistBatch DB integrity', () => {
  test('messages are queryable after persistBatch', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    await persistBatch(db, 'acc1', 'g1', [
      rawMsg('10', 10000, 'u1', 'Alice', 'first'),
      rawMsg('20', 20000, 'u2', 'Bob', 'second'),
      rawMsg('30', 30000, 'u1', 'Alice', 'third'),
    ]);

    const msgs: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'acc1',
      groupId: 'g1',
      limit: 10,
    });
    assert.equal(msgs.length, 3);
    assert.equal(msgs[0].messageId, '10'); // ASC order
    assert.equal(msgs[2].messageId, '30');

    const alice: Record<string, unknown>[] = msgs.filter((m) => m.senderName === 'Alice');
    assert.equal(alice.length, 2);

    await db.close();
  });
});

// ── Ingest policy (F-A): durable alert eligibility ───────────────────────────

describe('persistBatch ingest policy', () => {
  test('alert eligibility follows the declared source and only ever upgrades', async () => {
    const db: ChatDatabase = await makeDb();
    await seedAccount(db);
    await seedGroup(db);

    // 1. History backfill: persisted index-only — the matcher's compensating
    //    scan must never turn it into an alert.
    await persistBatch(db, 'acc1', 'g1', [rawMsg('1', 1000, 'u1', 'Alice', 'old history')], {
      source: 'backfill',
      alertEligible: false,
    });
    assert.equal(await db.alerts.backfillAlertEventsFromMessages(10), 0);

    // 2. The same message re-seen by the realtime pipeline upgrades to eligible.
    await persistBatch(db, 'acc1', 'g1', [rawMsg('1', 1000, 'u1', 'Alice', 'old history')], {
      source: 'realtime',
      alertEligible: true,
    });
    assert.equal(await db.alerts.backfillAlertEventsFromMessages(10), 1);

    // 3. Sticky upward: a later backfill re-crawl must NOT downgrade a live
    //    message back to ineligible.
    await persistBatch(db, 'acc1', 'g1', [rawMsg('2', 2000, 'u1', 'Alice', 'live message')], {
      source: 'realtime',
      alertEligible: true,
    });
    await persistBatch(db, 'acc1', 'g1', [rawMsg('2', 2000, 'u1', 'Alice', 'live message')], {
      source: 'backfill',
      alertEligible: false,
    });
    assert.equal(await db.alerts.backfillAlertEventsFromMessages(10), 1);

    // 4. Fail-closed default: an undeclared caller can never create alerts.
    await persistBatch(db, 'acc1', 'g1', [rawMsg('3', 3000, 'u2', 'Bob', 'undeclared')]);
    assert.equal(await db.alerts.backfillAlertEventsFromMessages(10), 0);

    await db.close();
  });
});
