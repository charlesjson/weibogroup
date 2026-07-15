import { writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { Pool } from 'pg';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { formatZonedDateTime, rangeBoundaryEpoch } from '../time.js';
import { minMessageId } from '../utils/message-id.js';
import { randInt } from '../utils/random.js';
import { createCookieWeiboGateway } from '../weibo/gateway.js';
import { WeiboApiError, type WeiboMessage } from '../weibo/api.js';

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

/** Filesystem-safe boundary for the output filename; date-only inputs pass through unchanged. */
export function boundaryFileSlug(input: string): string {
  return input.trim().replace(/[T ]/, 'T').replace(/:/g, '');
}

export const TRANSIENT_RETRY_DELAYS_MS = [10_000, 30_000, 90_000];

/**
 * A page fetch worth retrying: socket-level failures (undici surfaces them as
 * `TypeError: fetch failed`), timeouts, transient HTTP errors, and rate limits.
 * Auth, risk-control, and malformed responses are not retried — hammering a
 * rejected session is exactly what gets an account flagged.
 */
export function isTransientQueryError(error: unknown): boolean {
  if (error instanceof WeiboApiError) {
    return error.code === 'timeout' || error.code === 'http' || error.code === 'rate-limit';
  }
  return error instanceof TypeError;
}

export async function queryPageWithRetry<T>(
  fetchPage: () => Promise<T>,
  renewLease: () => Promise<boolean>,
  delaysMs: readonly number[] = TRANSIENT_RETRY_DELAYS_MS,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fetchPage();
    } catch (error) {
      if (attempt >= delaysMs.length || !isTransientQueryError(error)) throw error;
      const delay = delaysMs[attempt];
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`  transient fetch failure (${detail}); retry ${attempt + 1}/${delaysMs.length} in ${Math.round(delay / 1000)}s`);
      await new Promise((resolve) => setTimeout(resolve, delay));
      // Backoffs can outlive the lease TTL; a lost lease means another owner
      // may be crawling, so abort instead of racing it.
      if (!(await renewLease())) throw error;
    }
  }
}

export interface VerificationCursorQuery {
  query(sql: string, params: unknown[]): Promise<{ rows: Array<{ message_id: string }> }>;
}

interface VerificationStatsRow {
  count: number | string;
  first: number | string | null;
  last: number | string | null;
}

// Same defaults and lease TTL as the CLI history crawler (history-crawl-core.ts):
// this tool talks to Weibo, so it must hold the account lease and keep human pacing.
const VERIFY_LEASE_TTL_SECONDS = Number(process.env.ACCOUNT_LEASE_TTL_SEC || 120);
const DEFAULT_MIN_DELAY_MS = 6_000;
const DEFAULT_MAX_DELAY_MS = 18_000;

export interface VerificationLeaseDb {
  accounts: {
    getAccount(accountId: string): Promise<{ configId?: string | null } | undefined>;
    acquireAccountLease(accountId: string, owner: string, ttlSeconds: number): Promise<boolean>;
    renewAccountLease(accountId: string, owner: string, ttlSeconds: number): Promise<boolean>;
    releaseAccountLease(accountId: string, owner: string): Promise<void>;
  };
}

export interface VerificationLease {
  leaseKey: string;
  owner: string;
  renew(): Promise<boolean>;
  release(): Promise<void>;
}

/**
 * Acquire the per-account lease before touching Weibo, exactly like the CLI
 * history crawler: the collector owns the account while it holds the lease, so
 * an unavailable lease means "skip this account", never "walk anyway".
 */
export async function acquireVerificationLease(db: VerificationLeaseDb, accountId: string): Promise<VerificationLease | undefined> {
  const account = await db.accounts.getAccount(accountId);
  const leaseKey = String(account?.configId || accountId);
  const owner = `${hostname()}#${process.pid}:verify-range`;
  const acquired = await db.accounts.acquireAccountLease(leaseKey, owner, VERIFY_LEASE_TTL_SECONDS);
  if (!acquired) return undefined;
  return {
    leaseKey,
    owner,
    renew: () => db.accounts.renewAccountLease(leaseKey, owner, VERIFY_LEASE_TTL_SECONDS),
    release: () => db.accounts.releaseAccountLease(leaseKey, owner),
  };
}

export async function selectVerificationStartCursor(
  pool: VerificationCursorQuery,
  accountId: string,
  groupId: string,
  toTs: number,
): Promise<string> {
  const startRow = await pool.query(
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
  const minDelayMs = Number(getArg('min-delay')) * 1000 || DEFAULT_MIN_DELAY_MS;
  const maxDelayMs = Math.max(minDelayMs, Number(getArg('max-delay')) * 1000 || DEFAULT_MAX_DELAY_MS);

  if (!fromDate || !toDate) {
    throw new Error('Usage: tsx src/tools/verify-range-cookies.ts --from "YYYY-MM-DD[ HH:mm[:ss]]" --to "YYYY-MM-DD[ HH:mm[:ss]]" [--account <id>] [--group <name-or-id>] [--min-delay <s>] [--max-delay <s>]');
  }

  const config = loadConfig();
  const parsedFromTs = rangeBoundaryEpoch(fromDate, 'start', config.timezone);
  const parsedToTs = rangeBoundaryEpoch(toDate, 'end', config.timezone);
  if (parsedFromTs == null || parsedToTs == null || parsedFromTs > parsedToTs) {
    throw new Error('Invalid date range. Use YYYY-MM-DD or "YYYY-MM-DD HH:mm[:ss]" (times in the configured timezone).');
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

    const rowsByAccount = new Map<string, typeof groupRows.rows>();
    for (const row of groupRows.rows) {
      const key = String(row.account_id);
      rowsByAccount.set(key, [...(rowsByAccount.get(key) ?? []), row]);
    }

    for (const [accountId, accountGroups] of rowsByAccount) {
      const lease = await acquireVerificationLease(db, accountId);
      if (!lease) {
        console.warn(`${accountId}: account lease is held elsewhere (collector or CLI); skipping ${accountGroups.length} group(s)\n`);
        for (const group of accountGroups) {
          results.push({
            accountId,
            groupId: String(group.group_id),
            groupName: String(group.name),
            stoppedReason: 'account-leased',
          });
        }
        continue;
      }

      try {
        const gateway = createCookieWeiboGateway(db, accountId);

        for (const group of accountGroups) {
          const groupId = String(group.group_id);
          const groupName = String(group.name);

          const dbStats = await pool.query<VerificationStatsRow>(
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
          let cursor = await selectVerificationStartCursor({
            query: async (sql: string, params: unknown[]) => pool.query<{ message_id: string }>(sql, params),
          }, accountId, groupId, toTs);
          const seenApiIds = new Set<string>();
          const missing: Array<{ id: string; time?: number; senderName?: string; content?: string }> = [];
          let apiInRange = 0;
          let pageNo = 0;
          let stoppedReason = 'range-start';

          console.log(`${groupName} (${accountId}/${groupId})`);
          console.log(`  DB: ${dbStats.rows[0]?.count ?? 0} messages`);

          while (true) {
            if (!(await lease.renew())) {
              stoppedReason = 'lease-lost';
              break;
            }
            const page = await queryPageWithRetry(() => gateway.queryMessages(groupId, cursor, pageSize), lease.renew);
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
            await new Promise((resolve) => setTimeout(resolve, randInt(minDelayMs, maxDelayMs)));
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
        await lease.release().catch(() => undefined);
      }
    }
  } finally {
    await pool.end();
    await db.close();
  }

  const output = `verify-range-${boundaryFileSlug(fromDate)}-${boundaryFileSlug(toDate)}.json`;
  writeFileSync(output, JSON.stringify({ checkedAt, checkedAtEpoch, fromDate, toDate, timeZone: config.timezone, results }, null, 2));

  const totalMissing = results.reduce((sum, result) => sum + Number(result.missingCount || 0), 0);
  console.log(`Saved: ${output}`);
  console.log(`Total missing: ${totalMissing}`);
  if (totalMissing > 0) process.exitCode = 2;
}

if (/verify-range-cookies\.[tj]s$/.test(process.argv[1] ?? '')) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
