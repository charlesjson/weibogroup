import { writeFileSync } from 'node:fs';
import { Pool } from 'pg';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { dayEndEpoch, dayStartEpoch, formatZonedDateTime } from '../time.js';
import { minMessageId } from '../utils/message-id.js';
import { createCookieWeiboGateway } from '../weibo/gateway.js';
import type { WeiboMessage } from '../weibo/api.js';

function getArg(name: string): string | undefined {
  const eqArg = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  if (eqArg) return eqArg.slice(name.length + 3);
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function fmt(epoch: number, timeZone: string): string {
  return formatZonedDateTime(epoch, timeZone);
}

function localDatabaseUrl(databaseUrl: string): string {
  try {
    const url = new URL(databaseUrl);
    if (url.hostname === 'postgres') url.hostname = '127.0.0.1';
    return url.toString();
  } catch {
    return databaseUrl;
  }
}

function messageId(message: WeiboMessage): string {
  return String(message.id ?? message.mid ?? '');
}

type Queryable = Pick<Pool, 'query'>;

export async function selectVerificationStartCursor(
  pool: Queryable,
  accountId: string,
  groupId: string,
  toTs: number,
): Promise<string> {
  const startRow = await pool.query<{ message_id: string }>(
    `SELECT message_id
     FROM messages
     WHERE account_id = $1 AND group_id = $2 AND is_deleted = 0
       AND message_time > $3
     ORDER BY message_time ASC, message_id ASC
     LIMIT 1`,
    [accountId, groupId, toTs],
  );
  return startRow.rows[0]?.message_id || '0';
}

async function main(): Promise<void> {
  const fromDate = getArg('from');
  const toDate = getArg('to');
  const groupFilter = getArg('group');
  const accountFilter = getArg('account');
  const pageSize = Math.max(1, Math.min(Number(getArg('page-size') || 50), 100));

  if (!fromDate || !toDate) {
    throw new Error('Usage: tsx src/tools/verify-range-cookies.ts --from YYYY-MM-DD --to YYYY-MM-DD [--account <id>] [--group <name-or-id>]');
  }

  const config = loadConfig();
  const parsedFromTs = dayStartEpoch(fromDate, config.timezone);
  const parsedToTs = dayEndEpoch(toDate, config.timezone);
  if (parsedFromTs == null || parsedToTs == null || parsedFromTs > parsedToTs) {
    throw new Error('Invalid date range. Use YYYY-MM-DD format.');
  }
  const fromTs = parsedFromTs;
  const toTs = parsedToTs;

  const databaseUrl = localDatabaseUrl(process.env.WEIBO_CHAT_DB_URL || process.env.DATABASE_URL || config.databaseUrl);
  const db = await ChatDatabase.open(databaseUrl);
  const pool = new Pool({ connectionString: databaseUrl });
  const checkedAtEpoch = Math.floor(Date.now() / 1000);
  const checkedAt = formatZonedDateTime(checkedAtEpoch, config.timezone);
  const results: Array<Record<string, unknown>> = [];

  try {
    const groupRows = await pool.query<{
      account_id: string;
      group_id: string;
      name: string;
    }>(
      `SELECT account_id, group_id, name
       FROM groups
       WHERE tracked = 1
         AND ($1::text IS NULL OR account_id = $1)
         AND ($2::text IS NULL OR group_id = $2 OR name = $2 OR name LIKE '%' || $2 || '%')
       ORDER BY account_id, name`,
      [accountFilter ?? null, groupFilter ?? null],
    );

    if (groupRows.rows.length === 0) throw new Error('No tracked groups matched the requested filters.');

    console.log(`Range: ${fromDate} -> ${toDate} (${fmt(fromTs, config.timezone)} -> ${fmt(toTs, config.timezone)}, ${config.timezone})`);
    console.log(`Groups: ${groupRows.rows.length}\n`);

    for (const group of groupRows.rows) {
      const accountId = String(group.account_id);
      const groupId = String(group.group_id);
      const groupName = String(group.name);
      const gateway = createCookieWeiboGateway(db, accountId);

      const dbStats = await pool.query(
        `SELECT count(*)::int AS count, min(message_time) AS first, max(message_time) AS last
         FROM messages
         WHERE account_id = $1 AND group_id = $2 AND is_deleted = 0
           AND message_time BETWEEN $3 AND $4`,
        [accountId, groupId, fromTs, toTs],
      );
      const knownRows = await pool.query<{ message_id: string }>(
        `SELECT message_id
         FROM messages
         WHERE account_id = $1 AND group_id = $2 AND is_deleted = 0
           AND message_time BETWEEN $3 AND $4`,
        [accountId, groupId, fromTs, toTs],
      );
      const knownIds = new Set(knownRows.rows.map((row) => String(row.message_id)));
      let cursor = await selectVerificationStartCursor(pool, accountId, groupId, toTs);
      const seenApiIds = new Set<string>();
      const missing: Array<{ id: string; time?: number; senderName?: string; content?: string }> = [];
      let apiInRange = 0;
      let pageNo = 0;
      let stoppedReason = 'range-start';

      console.log(`${groupName} (${accountId}/${groupId})`);
      console.log(`  DB: ${dbStats.rows[0]?.count ?? 0} messages`);

      while (true) {
        const page = await gateway.queryMessages(groupId, cursor, pageSize);
        const messages = page.messages || [];
        if (messages.length === 0) {
          stoppedReason = 'empty-page';
          break;
        }
        pageNo += 1;

        let oldestTime = Number.POSITIVE_INFINITY;
        for (const message of messages) {
          const id = messageId(message);
          if (!id || seenApiIds.has(id)) continue;
          seenApiIds.add(id);
          const time = typeof message.time === 'number' ? message.time : 0;
          if (time > 0) oldestTime = Math.min(oldestTime, time);
          if (time < fromTs || time > toTs) continue;
          apiInRange += 1;
          if (!knownIds.has(id)) {
            const fromUser = message.from_user as Record<string, unknown> | undefined;
            missing.push({
              id,
              time,
              senderName: fromUser?.screen_name == null ? undefined : String(fromUser.screen_name),
              content: message.content == null ? undefined : String(message.content).slice(0, 200),
            });
          }
        }

        if (pageNo % 50 === 0 || missing.length > 0) {
          console.log(`  page ${pageNo}: apiInRange=${apiInRange}, missing=${missing.length}, oldest=${Number.isFinite(oldestTime) ? fmt(oldestTime, config.timezone) : '?'}`);
        }
        if (Number.isFinite(oldestTime) && oldestTime < fromTs) break;
        const nextCursor = minMessageId(messages.map((message) => messageId(message)).filter(Boolean));
        if (!nextCursor || nextCursor === cursor) {
          stoppedReason = 'cursor-stalled';
          break;
        }
        cursor = nextCursor;
        if (pageNo % 10 === 0) await new Promise((resolve) => setTimeout(resolve, 200));
      }

      const result = {
        accountId,
        groupId,
        groupName,
        dbCount: Number(dbStats.rows[0]?.count || 0),
        dbFirst: dbStats.rows[0]?.first == null ? null : Number(dbStats.rows[0].first),
        dbLast: dbStats.rows[0]?.last == null ? null : Number(dbStats.rows[0].last),
        apiInRange,
        pageCount: pageNo,
        missingCount: missing.length,
        stoppedReason,
        missing,
      };
      results.push(result);
      console.log(`  done: pages=${pageNo}, apiInRange=${apiInRange}, missing=${missing.length}, stop=${stoppedReason}\n`);
    }
  } finally {
    await pool.end();
    await db.close();
  }

  const output = `verify-range-${fromDate}-${toDate}.json`;
  writeFileSync(output, JSON.stringify({ checkedAt, checkedAtEpoch, fromDate, toDate, timeZone: config.timezone, results }, null, 2));

  const totalMissing = results.reduce((sum, result) => sum + Number(result.missingCount || 0), 0);
  console.log(`Saved: ${output}`);
  console.log(`Total missing: ${totalMissing}`);
  if (totalMissing > 0) process.exitCode = 2;
}

if (/verify-range-cookies\.[tj]s$/.test(process.argv[1] ?? '')) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
