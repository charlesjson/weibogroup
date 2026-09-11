import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { legacyQuoteVisibleTextSql } from './quote-index.js';
import { parseQuoteContent } from '../weibo/quote-parser.js';
import { createTestDatabase } from './testing.js';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';

test('indexed tail extraction equals the legacy expression and parser on nested and long replies', async () => {
  const client = new pg.Client({ connectionString: process.env.WEIBO_CHAT_TEST_DATABASE_URL
    ?? 'postgres://postgres:postgres@localhost:5432/weibogroup' });
  await client.connect();
  try {
    const db = drizzle(client);
    const sep = '」\n- - - - - - - - - - - - - - -\n';
    const values: Array<string | null> = [null, '', '普通正文', '「没有分隔符', `「原文${sep}回复`,
      `「@甲:「@乙:原文${sep}内层${sep}外层`, `「${'长引用'.repeat(1500)}${sep}${'尾部'.repeat(300)}`,
      `「原文${sep}`, `「a${sep}多行\n回复\n`, `「原文${sep}100%_\\😀`, `「原文」\r\n---\r\n回复`];
    for (const content of values) {
      const result = await db.execute(sql`SELECT ${legacyQuoteVisibleTextSql(sql`${content}::text`)} AS fast,
        regexp_replace(${content}::text, '^.*」' || chr(10) || '- - - - - - - - - - - - - - -' || chr(10), '', 's') AS old`);
      assert.equal(result.rows[0]!.fast, result.rows[0]!.old);
      const parsed = content && parseQuoteContent(content);
      if (parsed) assert.equal(result.rows[0]!.fast, parsed.text);
    }
  } finally { await client.end(); }
});

test('batched indexed lookups preserve exact, legacy, Unicode and escaped-prefix candidates', async () => {
  const db = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({ ownerUserId: BOOTSTRAP_OWNER_ID, accountId: 'a', profileDir: '/tmp/quote-index-test' });
    await db.groups.upsertGroup('a', 'g', 'group');
    const contents = Array.from({ length: 40 }, (_, i) => `消息-${i}`);
    contents.push('😀'.repeat(260) + '甲', '😀'.repeat(260) + '乙', '100%_\\匹配', '100XX不匹配');
    const sep = '」\n- - - - - - - - - - - - - - -\n';
    contents.push(`「内层${sep}legacy tail`);
    for (let i = 0; i < contents.length; i++) {
      await db.messages.upsertMessage({ accountId: 'a', groupId: 'g', messageId: String(i + 1),
        messageTime: i + 1, senderUid: 'sender', senderName: 'sender', content: contents[i]!, rawJson: {} });
    }
    const exact = [...contents.slice(0, 40), contents[40]!, 'legacy tail'];
    const batch = await db.messages['loadQuoteSourceRowsByTexts']('a', 'g', exact, ['100%_\\']);
    const ids = new Set<string>();
    for (const text of exact) {
      for (const source of await db.messages['loadQuoteSourceRowsByTexts']('a', 'g', [text], [])) ids.add(source.messageId);
    }
    for (const source of await db.messages['loadQuoteSourceRowsByTexts']('a', 'g', [], ['100%_\\'])) ids.add(source.messageId);
    assert.deepEqual(batch.map(r => r.messageId).sort(), [...ids].sort());
    assert.equal(ids.size, 43);
    assert.ok(!ids.has('42')); // same first 256 Unicode code points, different full text
    assert.ok(!ids.has('44')); // percent and underscore must remain literal
  } finally { await db.close(); }
});
