/**
 * Backfill the `quote` jsonb column for existing messages.
 *
 * The same recursive matcher used by realtime/history ingestion is applied to
 * every stored quote node. This matters when a source message is itself a
 * quote: Weibo may quote that source's visible reply text rather than its
 * serialized envelope, and every nested source needs its own sender/messageId.
 *
 * Usage: npx tsx scripts/backfill-quotes.ts
 */
import pg from 'pg';
import { parseQuoteContent } from '../src/weibo/quote-parser.js';
import {
  quoteNeedsResolution,
  resolveQuoteTree,
  type QuoteBoundary,
  type QuoteSource,
} from '../src/weibo/quote-tree.js';

const BATCH_SIZE = 500;
const MEDIA_QUOTE_PLACEHOLDERS_SQL = "'图片', '文件', '视频', '链接', '微博', '表情', '动画表情'";

function escapeLike(value: string): string {
  return value.replace(/[%_\\]/g, '\\$&');
}

// Keep the one-off backfill's ordering identical to MessagesRepo. Weibo mids
// are numeric strings larger than Number.MAX_SAFE_INTEGER, so plain text
// comparison is not a valid chronology tie-breaker.
function messageIdOrderSql(column: string): string {
  const normalizedNumeric = `coalesce(nullif(ltrim(${column}::text, '0'), ''), '0')`;
  return `CASE
    WHEN ${column}::text <> '' AND translate(${column}::text, '0123456789', '') = ''
    THEN '0:' || lpad(length(${normalizedNumeric})::text, 10, '0') || ':' || ${normalizedNumeric}
    ELSE '1:' || ${column}::text
  END`;
}

async function findMessageSource(
  client: pg.Client,
  accountId: string,
  groupId: string,
  messageId: string,
): Promise<QuoteSource | undefined> {
  const result = await client.query<{
    message_id: string;
    message_time: number | null;
    sender_name: string | null;
    content: string | null;
    visible_text: string | null;
  }>(`
    SELECT source.message_id, source.message_time,
           coalesce(nullif(source.sender_name, ''), nullif(source_user.screen_name, '')) AS sender_name,
           source.content,
           source.quote->>'text' AS visible_text
    FROM messages AS source
    LEFT JOIN users AS source_user
      ON source_user.account_id = source.account_id
      AND source_user.uid = source.sender_uid
    WHERE source.account_id = $1
      AND source.group_id = $2
      AND source.is_deleted = 0
      AND source.message_id = $3
    LIMIT 1
  `, [accountId, groupId, messageId]);
  const row = result.rows[0];
  return row ? {
    messageId: row.message_id,
    messageTime: row.message_time,
    senderName: row.sender_name,
    content: row.content,
    visibleText: row.visible_text,
  } : undefined;
}

async function findQuotedMessage(
  client: pg.Client,
  accountId: string,
  groupId: string,
  quotedContent: string,
  quotedSender: string | null,
  before: QuoteBoundary,
): Promise<QuoteSource | undefined> {
  const isPrefix = quotedContent.endsWith('…');
  const contentValue = isPrefix
    ? `${escapeLike(quotedContent.slice(0, -1))}%`
    : quotedContent;
  const contentCondition = isPrefix
    ? `(source.content LIKE $3 ESCAPE '\\' OR source.quote->>'text' LIKE $3 ESCAPE '\\')`
    : `(source.content = $3 OR source.quote->>'text' = $3)`;
  const params: unknown[] = [accountId, groupId, contentValue, before.messageTime ?? 0, before.messageId];
  const chronologyCondition = before.messageTime == null
    ? `${messageIdOrderSql('source.message_id')} < ${messageIdOrderSql('$5')}`
    : `(
        coalesce(source.message_time, 0) < $4
        OR (
          coalesce(source.message_time, 0) = $4
          AND ${messageIdOrderSql('source.message_id')} < ${messageIdOrderSql('$5')}
        )
      )`;
  let query = `
    SELECT source.message_id, source.message_time,
           coalesce(nullif(source.sender_name, ''), nullif(source_user.screen_name, '')) AS sender_name,
           source.content,
           source.quote->>'text' AS visible_text
    FROM messages AS source
    LEFT JOIN users AS source_user
      ON source_user.account_id = source.account_id
      AND source_user.uid = source.sender_uid
    WHERE source.account_id = $1
      AND source.group_id = $2
      AND source.is_deleted = 0
      AND ${contentCondition}
      AND source.message_id <> $5
      AND (${chronologyCondition})
  `;
  if (quotedSender) {
    query += ` AND coalesce(nullif(source.sender_name, ''), nullif(source_user.screen_name, '')) = $${params.length + 1}`;
    params.push(quotedSender);
  }
  query += `
    ORDER BY coalesce(source.message_time, 0) DESC,
             ${messageIdOrderSql('source.message_id')} DESC,
             source.message_id DESC
    LIMIT 1
  `;
  const result = await client.query<{
    message_id: string;
    message_time: number | null;
    sender_name: string | null;
    content: string | null;
    visible_text: string | null;
  }>(query, params);
  const row = result.rows[0];
  return row ? {
    messageId: row.message_id,
    messageTime: row.message_time,
    senderName: row.sender_name,
    content: row.content,
    visibleText: row.visible_text,
  } : undefined;
}

async function updateQuote(
  client: pg.Client,
  row: { account_id: string; group_id: string; message_id: string; quote: unknown },
  nextQuote: unknown,
): Promise<boolean> {
  const result = await client.query(
    `UPDATE messages
     SET quote = $1, updated_at = EXTRACT(EPOCH FROM now())::int
     WHERE account_id = $2
       AND group_id = $3
       AND message_id = $4
       AND quote IS NOT DISTINCT FROM $5::jsonb`,
    [JSON.stringify(nextQuote), row.account_id, row.group_id, row.message_id, JSON.stringify(row.quote ?? null)],
  );
  return (result.rowCount ?? 0) > 0;
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL
    ?? 'postgres://postgres:5432/weibogroup';
  const client = new pg.Client({ connectionString });
  await client.connect();
  console.log('connected to', connectionString);

  try {
    const column = await client.query(`
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'messages' AND column_name = 'quote'
    `);
    if (column.rowCount !== 1) throw new Error('messages.quote is missing; run database migrations first');

    let totalUpdated = 0;
    let totalProcessed = 0;
    let totalLinked = 0;
    let cursor: { accountId: string; groupId: string; messageTime: number; messageId: string } | undefined;

    for (;;) {
      const { rows } = await client.query<{
        account_id: string; group_id: string; message_id: string;
        message_time: number | null; content: string; quote: unknown;
      }>(`
        SELECT account_id, group_id, message_id, message_time, content, quote
        FROM messages
        WHERE (
            quote IS NULL
            OR quote = 'null'::jsonb
            OR quote->'nested' IS NOT NULL
            OR (
              quote->>'messageId' IS NULL
              AND quote->>'quotedContent' NOT IN (${MEDIA_QUOTE_PLACEHOLDERS_SQL})
            )
            OR (
              quote->>'messageId' IS NOT NULL
            )
          )
          AND content LIKE '「%'
          AND content LIKE '%' || chr(10) || '- - - - - - - - - - - - - - -' || chr(10) || '%'
          AND is_deleted = 0
          AND ($2::text IS NULL OR (
            account_id, group_id, coalesce(message_time, 0), ${messageIdOrderSql('message_id')}, message_id
          ) > ($2, $3, $4, ${messageIdOrderSql('$5')}, $5))
        ORDER BY account_id, group_id, coalesce(message_time, 0), ${messageIdOrderSql('message_id')}, message_id
        LIMIT $1
      `, [BATCH_SIZE, cursor?.accountId ?? null, cursor?.groupId ?? '', cursor?.messageTime ?? 0, cursor?.messageId ?? '']);

      if (rows.length === 0) break;

      for (const row of rows) {
        totalProcessed++;
        const reparsed = parseQuoteContent(row.content);
        const stored = row.quote && typeof row.quote === 'object'
          ? row.quote as ReturnType<typeof parseQuoteContent>
          : undefined;
        const parsed = stored ?? reparsed;
        if (!parsed) {
          if (row.quote !== null) {
            if (await updateQuote(client, row, null)) totalUpdated++;
          }
          continue;
        }

        if (quoteNeedsResolution(parsed)) {
          const resolved = await resolveQuoteTree(parsed, {
            messageId: row.message_id,
            messageTime: row.message_time,
          }, {
            findById: (messageId) => findMessageSource(client, row.account_id, row.group_id, messageId),
            findByContent: (quotedContent, quotedSender, before) => findQuotedMessage(
              client,
              row.account_id,
              row.group_id,
              quotedContent,
              quotedSender,
              before,
            ),
          });
          totalLinked += resolved.linkedCount;
          if (resolved.changed || !stored) {
            if (await updateQuote(client, row, resolved.quote)) totalUpdated++;
          }
        } else if (!stored) {
          if (await updateQuote(client, row, parsed)) totalUpdated++;
        }
      }

      const last = rows.at(-1)!;
      cursor = {
        accountId: last.account_id,
        groupId: last.group_id,
        messageTime: last.message_time ?? 0,
        messageId: last.message_id,
      };

      console.log(`processed ${totalProcessed}, updated ${totalUpdated}, linked ${totalLinked}`);
    }

    console.log(`done: ${totalProcessed} scanned, ${totalUpdated} updated, ${totalLinked} linked`);
  } finally {
    await client.end();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
