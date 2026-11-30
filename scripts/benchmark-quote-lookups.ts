/** Read-only performance probe against real quote lookup SQL. */
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../src/db/schema.js';
import { MessagesRepo } from '../src/db/repo/messages.js';
import { createHash } from 'node:crypto';
import type { QueryResult } from 'pg';

async function main() {
  const client: pg.Client = new pg.Client({
    connectionString:
      process.env.WEIBO_CHAT_DB_URL ?? 'postgres://postgres:postgres@localhost:5432/weibogroup',
  });
  await client.connect();
  let last: { query: string; params: unknown[] } | undefined;
  try {
    await client.query('SET default_transaction_read_only=on');
    await client.query("SET statement_timeout='5s'");
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const account: string = process.argv[2] ?? '8014516591',
      group: string = process.argv[3] ?? '4761715839862414';
    const sample: QueryResult = await client.query(
      `SELECT quote->>'quotedContent' AS text FROM messages
      WHERE account_id=$1 AND group_id=$2 AND quote->>'quotedContent' IS NOT NULL
      ORDER BY message_time DESC LIMIT 1000`,
      [account, group],
    );
    const repo: MessagesRepo = new MessagesRepo(
      drizzle(client, {
        schema,
        logger: {
          logQuery(query, params) {
            last = { query, params };
          },
        },
      }),
    );
    const start: number = performance.now();
    let failure: unknown;
    try {
      if (process.argv.includes('--page')) {
        const page: QueryResult = await client.query(
          `SELECT message_id AS "messageId", content, message_time AS "messageTime", quote,
          false AS inserted, true AS changed FROM messages WHERE account_id=$1 AND group_id=$2
          AND message_id <= '5341646770405560' ORDER BY message_time DESC LIMIT 20`,
          [account, group],
        );
        const result: Awaited<ReturnType<typeof repo.resolveQuotesForBatch>> =
          await repo.resolveQuotesForBatch(account, group, page.rows);
        console.log(JSON.stringify({ result, durationMs: Math.round(performance.now() - start) }));
      } else {
        const rows: { messageId: string }[] = await repo['loadQuoteSourceRowsByTexts'](
          account,
          group,
          sample.rows.map((r) => r.text),
          ['我', '你', '这'],
        );
        console.log(
          JSON.stringify({
            candidates: rows.length,
            durationMs: Math.round(performance.now() - start),
            idsHash: createHash('sha256')
              .update(
                rows
                  .map((r) => r.messageId)
                  .sort()
                  .join('\n'),
              )
              .digest('hex'),
          }),
        );
      }
    } catch (error: unknown) {
      failure = error;
      console.log(
        JSON.stringify({ timedOutOrFailed: true, durationMs: Math.round(performance.now() - start) }),
      );
    }
    await client.query('ROLLBACK');
    if (last) {
      const plan: QueryResult = await client.query('EXPLAIN (FORMAT JSON) ' + last.query, last.params);
      const summarize = (node: any): any => ({
        type: node['Node Type'],
        index: node['Index Name'],
        rows: node['Plan Rows'],
        plans: node.Plans?.map(summarize),
      });
      console.log(JSON.stringify(summarize(plan.rows[0]['QUERY PLAN'][0].Plan)));
    }
    if (failure) process.exitCode = 1;
  } finally {
    await client.end();
  }
}
main().catch((error) => {
  console.error(error.code ?? error.name);
  process.exitCode = 1;
});
