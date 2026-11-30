import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { legacyQuoteVisibleTextSql } from './quote-index.js';
import { parseQuoteContent } from '../weibo/quote-parser.js';
import { normalizeApiQuote } from '../weibo/quote-tree.js';
import { createTestDatabase } from './testing.js';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';
import type { ApiQuote } from '../types.js';

test('indexed tail extraction equals the legacy expression and parser on nested and long replies', async () => {
  const client: pg.Client = new pg.Client({
    connectionString:
      process.env.WEIBO_CHAT_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/weibogroup',
  });
  await client.connect();
  try {
    const db: NodePgDatabase<Record<string, never>> & { $client: pg.Client } = drizzle(client);
    const sep = '」\n- - - - - - - - - - - - - - -\n' satisfies string;
    const values: Array<string | null> = [
      null,
      '',
      '普通正文',
      '「没有分隔符',
      `「原文${sep}回复`,
      `「@甲:「@乙:原文${sep}内层${sep}外层`,
      `「${'长引用'.repeat(1500)}${sep}${'尾部'.repeat(300)}`,
      `「原文${sep}`,
      `「a${sep}多行\n回复\n`,
      `「原文${sep}100%_\\😀`,
      `「原文」\r\n---\r\n回复`,
    ];
    for (const content of values) {
      const result: pg.QueryResult<Record<string, unknown>> =
        await db.execute(sql`SELECT ${legacyQuoteVisibleTextSql(sql`${content}::text`)} AS fast,
        regexp_replace(${content}::text, '^.*」' || chr(10) || '- - - - - - - - - - - - - - -' || chr(10), '', 's') AS old`);
      assert.equal(result.rows[0]!.fast, result.rows[0]!.old);
      const parsed: '' | ApiQuote | null = content && parseQuoteContent(content);
      if (parsed) assert.equal(result.rows[0]!.fast, parsed.text);
    }
  } finally {
    await client.end();
  }
});

test('batched indexed lookups preserve exact, legacy, Unicode and escaped-prefix candidates', async () => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'a',
      profileDir: '/tmp/quote-index-test',
    });
    await db.groups.upsertGroup('a', 'g', 'group');
    const contents: string[] = Array.from({ length: 40 }, (_, i) => `消息-${i}`);
    contents.push('😀'.repeat(260) + '甲', '😀'.repeat(260) + '乙', '100%_\\匹配', '100XX不匹配');
    const sep = '」\n- - - - - - - - - - - - - - -\n' satisfies string;
    contents.push(`「内层${sep}legacy tail`);
    for (let i: number = 0; i < contents.length; i++) {
      await db.messages.upsertMessage({
        accountId: 'a',
        groupId: 'g',
        messageId: String(i + 1),
        messageTime: i + 1,
        senderUid: 'sender',
        senderName: 'sender',
        content: contents[i]!,
        rawJson: {},
      });
    }
    const exact: string[] = [...contents.slice(0, 40), contents[40]!, 'legacy tail'];
    // Exercise the public repair operation, including its batched source lookups.
    const references: string[] = [...exact, '100%_\\…'];
    const batch: {
      messageId: string;
      messageTime: number;
      content: string;
      inserted: boolean;
      changed: boolean;
      quote: { sender: string; text: string; quotedContent: string; nested: null };
    }[] = references.map((quotedContent, index) => ({
      messageId: String(1000 + index),
      messageTime: 1000 + index,
      content: `reply-${index}`,
      inserted: true,
      changed: true,
      quote: { sender: '', text: `reply-${index}`, quotedContent, nested: null },
    }));
    for (const row of batch) {
      await db.messages.upsertMessage({ accountId: 'a', groupId: 'g', ...row, rawJson: {} });
    }
    assert.equal((await db.messages.resolveQuotesForBatch('a', 'g', batch)).forwardLinked, 43);
    const rows: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: 'a',
      groupId: 'g',
      limit: 100,
    });
    const expectedIds: string[] = [
      ...Array.from({ length: 40 }, (_, index) => String(index + 1)),
      '41',
      '45',
      '43',
    ];
    for (const [index, reference] of batch.entries()) {
      const row: Record<string, unknown> | undefined = rows.find(
        (item) => item.messageId === reference.messageId,
      );
      assert.equal(
        normalizeApiQuote(row?.quote)?.messageId,
        expectedIds[index],
        reference.quote.quotedContent,
      );
    }
  } finally {
    await db.close();
  }
});
