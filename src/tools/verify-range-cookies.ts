import { renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { Pool } from 'pg';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { formatZonedDateTime, rangeBoundaryEpoch } from '../time.js';
import { minMessageId } from '../utils/message-id.js';
import { sleepInterruptibly } from '../utils/navigation.js';
import { randInt } from '../utils/random.js';
import { restoreAccount, type GoSession } from '../weibo/go-session.js';
import { createWeiboGateway } from '../weibo/gateway.js';
import { WeiboApiError, type WeiboMessage } from '../weibo/api.js';
import { QUERY_MESSAGES_MAX_COUNT, requireQueryMessagesCount } from '../weibo/urls.js';

function getArg(name: string): string | undefined {
  const eqArg: string | undefined = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  if (eqArg) return eqArg.slice(name.length + 3);
  const index: number = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function fmt(epoch: number, timeZone: string): string {
  return formatZonedDateTime(epoch, timeZone);
}

function localDatabaseUrl(databaseUrl: string): string {
  try {
    const url: URL = new URL(databaseUrl);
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

function filterFileSlug(input: string): string {
  return (
    input
      .trim()
      .replace(/[^\p{L}\p{N}._-]+/gu, '_')
      .replace(/^_+|_+$/g, '') || 'filter'
  );
}

export function verificationOutputFilename(
  fromDate: string,
  toDate: string,
  accountFilter?: string,
  groupFilter?: string,
): string {
  const suffix: string = [
    accountFilter ? `account-${filterFileSlug(accountFilter)}` : '',
    groupFilter ? `group-${filterFileSlug(groupFilter)}` : '',
  ]
    .filter(Boolean)
    .join('-');
  return `verify-range-${boundaryFileSlug(fromDate)}-${boundaryFileSlug(toDate)}${suffix ? `-${suffix}` : ''}.json`;
}

export function verificationPageSize(raw: string | undefined): number {
  const value: number = raw == null || raw.trim() === '' ? QUERY_MESSAGES_MAX_COUNT : Number(raw);
  return requireQueryMessagesCount(value, 'page-size');
}

export type VerificationStopReason =
  | 'range-start'
  | 'source-exhausted'
  | 'account-leased'
  | 'lease-lost'
  | 'cursor-stalled'
  | 'interrupted';

export interface VerificationResultSummary {
  missingCount: number;
  stoppedReason: VerificationStopReason;
}

const SUCCESSFUL_STOP_REASONS = new Set<VerificationStopReason>(['range-start']);

export function verificationExitCode(results: readonly VerificationResultSummary[]): 0 | 2 | 3 {
  if (results.length === 0) return 3;
  if (
    results.some(
      (result) =>
        !Number.isSafeInteger(result.missingCount) ||
        result.missingCount < 0 ||
        !SUCCESSFUL_STOP_REASONS.has(result.stoppedReason),
    )
  )
    return 3;
  return results.some((result) => result.missingCount > 0) ? 2 : 0;
}

class VerificationInterruptedError extends Error {
  constructor() {
    super('verification interrupted');
    this.name = 'VerificationInterruptedError';
  }
}

export const TRANSIENT_RETRY_DELAYS_MS: number[] = [10_000, 30_000, 90_000];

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
  shouldStop?: () => boolean,
): Promise<T> {
  for (let attempt: number = 0; ; attempt += 1) {
    try {
      return await fetchPage();
    } catch (error: unknown) {
      if (attempt >= delaysMs.length || !isTransientQueryError(error)) throw error;
      const delay: number = delaysMs[attempt];
      const detail: string = error instanceof Error ? error.message : String(error);
      console.warn(
        `  transient fetch failure (${detail}); retry ${attempt + 1}/${delaysMs.length} in ${Math.round(delay / 1000)}s`,
      );
      if (!(await sleepInterruptibly(delay, shouldStop))) throw new VerificationInterruptedError();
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
const VERIFY_LEASE_TTL_SECONDS: number = Number(process.env.ACCOUNT_LEASE_TTL_SEC || 120);
const DEFAULT_MIN_DELAY_MS = 6_000 satisfies number;
const DEFAULT_MAX_DELAY_MS = 18_000 satisfies number;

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
export async function acquireVerificationLease(
  db: VerificationLeaseDb,
  accountId: string,
): Promise<VerificationLease | undefined> {
  const account: Awaited<ReturnType<typeof db.accounts.getAccount>> = await db.accounts.getAccount(accountId);
  const leaseKey: string = String(account?.configId || accountId);
  const owner: string = `${hostname()}#${process.pid}:verify-range`;
  const acquired: boolean = await db.accounts.acquireAccountLease(leaseKey, owner, VERIFY_LEASE_TTL_SECONDS);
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
  const startRow: Awaited<ReturnType<typeof pool.query>> = await pool.query(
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
  const fromDate: string | undefined = getArg('from');
  const toDate: string | undefined = getArg('to');
  const groupFilter: string | undefined = getArg('group');
  const accountFilter: string | undefined = getArg('account');
  const pageSize: number = verificationPageSize(getArg('page-size'));
  const minDelayMs: number = Number(getArg('min-delay')) * 1000 || DEFAULT_MIN_DELAY_MS;
  const maxDelayMs: number = Math.max(minDelayMs, Number(getArg('max-delay')) * 1000 || DEFAULT_MAX_DELAY_MS);

  if (!fromDate || !toDate) {
    throw new Error(
      'Usage: tsx src/tools/verify-range-cookies.ts --from "YYYY-MM-DD[ HH:mm[:ss]]" --to "YYYY-MM-DD[ HH:mm[:ss]]" [--account <id>] [--group <name-or-id>] [--min-delay <s>] [--max-delay <s>]',
    );
  }

  const config: ReturnType<typeof loadConfig> = loadConfig();
  const parsedFromTs: number | undefined = rangeBoundaryEpoch(fromDate, 'start', config.timezone);
  const parsedToTs: number | undefined = rangeBoundaryEpoch(toDate, 'end', config.timezone);
  if (parsedFromTs == null || parsedToTs == null || parsedFromTs > parsedToTs) {
    throw new Error(
      'Invalid date range. Use YYYY-MM-DD or "YYYY-MM-DD HH:mm[:ss]" (times in the configured timezone).',
    );
  }
  const fromTs: number = parsedFromTs;
  const toTs: number = parsedToTs;

  const databaseUrl: string = localDatabaseUrl(
    process.env.WEIBO_CHAT_DB_URL || process.env.DATABASE_URL || config.databaseUrl,
  );
  const db: ChatDatabase = await ChatDatabase.open(databaseUrl);
  const pool: Pool = new Pool({ connectionString: databaseUrl });
  const checkedAtEpoch: number = Math.floor(Date.now() / 1000);
  const checkedAt: string = formatZonedDateTime(checkedAtEpoch, config.timezone);
  const results: Array<Record<string, unknown> & VerificationResultSummary> = [];
  let interruptedSignal: NodeJS.Signals | undefined;
  const requestShutdown = (signal: NodeJS.Signals): void => {
    if (interruptedSignal) return;
    interruptedSignal = signal;
    console.warn(`Received ${signal}; stopping after the current request and releasing the account lease.`);
  };
  const onSigint = (): void => requestShutdown('SIGINT');
  const onSigterm = (): void => requestShutdown('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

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

    console.log(
      `Range: ${fromDate} -> ${toDate} (${fmt(fromTs, config.timezone)} -> ${fmt(toTs, config.timezone)}, ${config.timezone})`,
    );
    console.log(`Groups: ${groupRows.rows.length}\n`);

    const rowsByAccount = new Map<string, typeof groupRows.rows>();
    for (const row of groupRows.rows) {
      const key: string = String(row.account_id);
      rowsByAccount.set(key, [...(rowsByAccount.get(key) ?? []), row]);
    }

    for (const [accountId, accountGroups] of rowsByAccount) {
      const lease: VerificationLease | undefined = await acquireVerificationLease(db, accountId);
      if (!lease) {
        console.warn(
          `${accountId}: account lease is held elsewhere (collector or CLI); skipping ${accountGroups.length} group(s)\n`,
        );
        for (const group of accountGroups) {
          results.push({
            accountId,
            groupId: String(group.group_id),
            groupName: String(group.name),
            missingCount: 0,
            stoppedReason: 'account-leased',
          });
        }
        continue;
      }

      let session: GoSession | undefined;
      try {
        session = (await restoreAccount(db, accountId, undefined, lease)).session;
        const gateway = createWeiboGateway(session);

        for (const group of accountGroups) {
          const groupId: string = String(group.group_id);
          const groupName: string = String(group.name);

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
          const knownIds: Set<string> = new Set(knownRows.rows.map((row) => String(row.message_id)));
          let cursor: string = await selectVerificationStartCursor(
            {
              query: async (sql: string, params: unknown[]) =>
                pool.query<{ message_id: string }>(sql, params),
            },
            accountId,
            groupId,
            toTs,
          );
          const seenApiIds = new Set<string>();
          const missing: Array<{ id: string; time?: number; senderName?: string; content?: string }> = [];
          let apiInRange: number = 0;
          let pageNo: number = 0;
          let stoppedReason: VerificationStopReason = 'range-start';

          console.log(`${groupName} (${accountId}/${groupId})`);
          console.log(`  DB: ${dbStats.rows[0]?.count ?? 0} messages`);

          while (true) {
            if (interruptedSignal) {
              stoppedReason = 'interrupted';
              break;
            }
            if (!(await lease.renew())) {
              stoppedReason = 'lease-lost';
              break;
            }
            let page: Awaited<ReturnType<typeof gateway.queryMessages>>;
            try {
              page = await queryPageWithRetry(
                () => gateway.queryMessages(groupId, cursor, pageSize),
                lease.renew,
                TRANSIENT_RETRY_DELAYS_MS,
                () => interruptedSignal !== undefined,
              );
            } catch (error: unknown) {
              if (error instanceof VerificationInterruptedError || interruptedSignal) {
                stoppedReason = 'interrupted';
                break;
              }
              throw error;
            }
            const messages: WeiboMessage[] = page.messages || [];
            if (messages.length === 0) {
              // An empty page before observing a message older than fromTs does
              // not prove that the requested interval was fully traversed.
              stoppedReason = 'source-exhausted';
              break;
            }
            pageNo += 1;

            let oldestTime: number = Number.POSITIVE_INFINITY;
            for (const message of messages) {
              const id: string = messageId(message);
              if (!id || seenApiIds.has(id)) continue;
              seenApiIds.add(id);
              const time: number = typeof message.time === 'number' ? message.time : 0;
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
              console.log(
                `  page ${pageNo}: apiInRange=${apiInRange}, missing=${missing.length}, oldest=${Number.isFinite(oldestTime) ? fmt(oldestTime, config.timezone) : '?'}`,
              );
            }
            if (Number.isFinite(oldestTime) && oldestTime < fromTs) break;
            const nextCursor: string | undefined = minMessageId(
              messages.map((message) => messageId(message)).filter(Boolean),
            );
            if (!nextCursor || nextCursor === cursor) {
              stoppedReason = 'cursor-stalled';
              break;
            }
            cursor = nextCursor;
            if (
              !(await sleepInterruptibly(
                randInt(minDelayMs, maxDelayMs),
                () => interruptedSignal !== undefined,
              ))
            ) {
              stoppedReason = 'interrupted';
              break;
            }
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
          } satisfies Record<string, unknown> & VerificationResultSummary;
          results.push(result);
          console.log(
            `  done: pages=${pageNo}, apiInRange=${apiInRange}, missing=${missing.length}, stop=${stoppedReason}\n`,
          );
          if (interruptedSignal) break;
        }
      } finally {
        await session?.close();
        await lease.release().catch(() => undefined);
      }
      if (interruptedSignal) break;
    }
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    await pool.end();
    await db.close();
  }

  const output: string = verificationOutputFilename(fromDate, toDate, accountFilter, groupFilter);
  const temporaryOutput: string = `${output}.tmp-${process.pid}`;
  writeFileSync(
    temporaryOutput,
    JSON.stringify(
      { checkedAt, checkedAtEpoch, fromDate, toDate, timeZone: config.timezone, results },
      null,
      2,
    ),
  );
  renameSync(temporaryOutput, output);

  const totalMissing: number = results.reduce((sum, result) => sum + Number(result.missingCount || 0), 0);
  const exitCode: 0 | 3 | 2 = verificationExitCode(results);
  console.log(`Saved: ${output}`);
  console.log(`Total missing: ${totalMissing}`);
  if (exitCode === 3)
    console.warn(
      'Verification was inconclusive for one or more groups; inspect stoppedReason in the result file.',
    );
  process.exitCode = interruptedSignal ? 130 : exitCode;
}

if (/verify-range-cookies\.[tj]s$/.test(process.argv[1] ?? '')) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
