/**
 * Backfill the `quote` jsonb column for existing messages.
 *
 * For each message whose `content` contains the Weibo quote/reply format:
 * 1. Parse the content into a structured `ParsedQuote` tree.
 * 2. Search for the actual referenced message in the same group by matching
 *    the quoted content (and sender name when available).
 * 3. Store the parsed structure with `messageId` pointing to the found message.
 *
 * Usage: npx tsx scripts/backfill-quotes.ts
 */
import pg from 'pg';
import { parseQuoteContent } from '../src/weibo/quote-parser.js';

const BATCH_SIZE = 500;

function escapeLike(value: string): string {
  return value.replace(/[%_\\]/g, '\\$&');
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL
    ?? 'postgres://postgres:5432/weibogroup';
  const client = new pg.Client({ connectionString });
  await client.connect();
  console.log('connected to', connectionString);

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
      message_time: number; content: string; sender_name: string | null; quote: unknown;
    }>(`
      SELECT account_id, group_id, message_id, coalesce(message_time, 0) AS message_time, content, sender_name, quote
      FROM messages
      WHERE (quote IS NULL OR (quote != 'null'::jsonb AND quote->>'messageId' IS NULL))
        AND content LIKE '「%'
        AND content LIKE '%' || chr(10) || '- - - - - - - - - - - - - - -' || chr(10) || '%'
        AND is_deleted = 0
        AND ($2::text IS NULL OR (account_id, group_id, coalesce(message_time, 0), message_id) > ($2, $3, $4, $5))
      ORDER BY account_id, group_id, coalesce(message_time, 0), message_id
      LIMIT $1
    `, [BATCH_SIZE, cursor?.accountId ?? null, cursor?.groupId ?? '', cursor?.messageTime ?? 0, cursor?.messageId ?? '']);

    if (rows.length === 0) break;

    for (const row of rows) {
      totalProcessed++;
      const parsed = row.quote && typeof row.quote === 'object'
        ? row.quote as ReturnType<typeof parseQuoteContent>
        : parseQuoteContent(row.content);
      if (!parsed) {
        await client.query(
          `UPDATE messages SET quote = 'null'::jsonb WHERE account_id = $1 AND group_id = $2 AND message_id = $3`,
          [row.account_id, row.group_id, row.message_id],
        );
        continue;
      }

      // Try to find the directly referenced message.
      // `quotedContent` is the raw content of the referenced message
      // (after stripping the @sender: prefix).
      const quotedContent = parsed.quotedContent;
      if (quotedContent) {
        // Exact match first, then prefix match (quotes may be truncated).
        const params: unknown[] = [row.account_id, row.group_id, quotedContent, row.message_time, row.message_id];
        let linkQuery = `
          SELECT message_id FROM messages
          WHERE account_id = $1 AND group_id = $2
            AND content = $3
            AND message_id <> $5
            AND (coalesce(message_time, 0) < $4 OR (coalesce(message_time, 0) = $4 AND message_id < $5))
        `;
        if (parsed.sender) {
          linkQuery += ` AND sender_name = $6`;
          params.push(parsed.sender);
        }
        linkQuery += ` ORDER BY coalesce(message_time, 0) DESC, message_id DESC LIMIT 1`;

        let linkResult = await client.query<{ message_id: string }>(linkQuery, params);

        // Fallback: prefix match (quoted content might be truncated).
        if (linkResult.rows.length === 0 && quotedContent.endsWith('…')) {
          const prefixParams: unknown[] = [
            row.account_id, row.group_id, `${escapeLike(quotedContent.slice(0, -1))}%`, row.message_time, row.message_id,
          ];
          let prefixQuery = `
            SELECT message_id FROM messages
            WHERE account_id = $1 AND group_id = $2
              AND content LIKE $3 ESCAPE '\\'
              AND message_id <> $5
              AND (coalesce(message_time, 0) < $4 OR (coalesce(message_time, 0) = $4 AND message_id < $5))
          `;
          if (parsed.sender) {
            prefixQuery += ` AND sender_name = $6`;
            prefixParams.push(parsed.sender);
          }
          prefixQuery += ` ORDER BY coalesce(message_time, 0) DESC, message_id DESC LIMIT 1`;
          linkResult = await client.query<{ message_id: string }>(prefixQuery, prefixParams);
        }

        if (linkResult.rows.length > 0) {
          parsed.messageId = linkResult.rows[0].message_id;
          totalLinked++;
        }
      }

      await client.query(
        `UPDATE messages SET quote = $1, updated_at = EXTRACT(EPOCH FROM now())::int
         WHERE account_id = $2 AND group_id = $3 AND message_id = $4`,
        [JSON.stringify(parsed), row.account_id, row.group_id, row.message_id],
      );
      totalUpdated++;
    }

    const last = rows.at(-1)!;
    cursor = { accountId: last.account_id, groupId: last.group_id, messageTime: last.message_time, messageId: last.message_id };

    console.log(`processed ${totalProcessed}, updated ${totalUpdated}, linked ${totalLinked}`);
  }

  console.log(`done: ${totalProcessed} scanned, ${totalUpdated} updated, ${totalLinked} linked`);
  await client.end();
}

main().catch((err) => { console.error(err); process.exit(1); });
