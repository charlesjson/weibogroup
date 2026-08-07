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

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL
    ?? 'postgres://postgres:5432/weibogroup';
  const client = new pg.Client({ connectionString });
  await client.connect();
  console.log('connected to', connectionString);

  // Ensure the column exists (migration 0050).
  await client.query('ALTER TABLE messages ADD COLUMN IF NOT EXISTS quote jsonb');

  let totalUpdated = 0;
  let totalProcessed = 0;
  let totalLinked = 0;

  for (;;) {
    const { rows } = await client.query<{
      account_id: string; group_id: string; message_id: string;
      message_time: number; content: string; sender_name: string | null;
    }>(`
      SELECT account_id, group_id, message_id, message_time, content, sender_name
      FROM messages
      WHERE quote IS NULL
        AND content LIKE '「%'
        AND content LIKE '%' || chr(10) || '- - - - - - - - - - - - - - -' || chr(10) || '%'
        AND is_deleted = 0
      ORDER BY account_id, group_id, message_time
      LIMIT $1
    `, [BATCH_SIZE]);

    if (rows.length === 0) break;

    for (const row of rows) {
      totalProcessed++;
      const parsed = parseQuoteContent(row.content);
      if (!parsed) continue;

      // Try to find the directly referenced message.
      // `quotedContent` is the raw content of the referenced message
      // (after stripping the @sender: prefix).
      const quotedContent = parsed.quotedContent;
      if (quotedContent) {
        // Exact match first, then prefix match (quotes may be truncated).
        const params: unknown[] = [row.account_id, row.group_id, quotedContent, row.message_time];
        let linkQuery = `
          SELECT message_id FROM messages
          WHERE account_id = $1 AND group_id = $2
            AND content = $3
            AND message_time < $4
        `;
        if (parsed.sender) {
          linkQuery += ` AND sender_name = $5`;
          params.push(parsed.sender);
        }
        linkQuery += ` ORDER BY message_time DESC LIMIT 1`;

        let linkResult = await client.query<{ message_id: string }>(linkQuery, params);

        // Fallback: prefix match (quoted content might be truncated).
        if (linkResult.rows.length === 0) {
          const prefixParams: unknown[] = [row.account_id, row.group_id, quotedContent + '%', row.message_time];
          let prefixQuery = `
            SELECT message_id FROM messages
            WHERE account_id = $1 AND group_id = $2
              AND content LIKE $3
              AND message_time < $4
          `;
          if (parsed.sender) {
            prefixQuery += ` AND sender_name = $5`;
            prefixParams.push(parsed.sender);
          }
          prefixQuery += ` ORDER BY message_time DESC LIMIT 1`;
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

    console.log(`processed ${totalProcessed}, updated ${totalUpdated}, linked ${totalLinked}`);
  }

  console.log(`done: ${totalProcessed} scanned, ${totalUpdated} updated, ${totalLinked} linked`);
  await client.end();
}

main().catch((err) => { console.error(err); process.exit(1); });
