import { hostname } from 'node:os';
import { performance } from 'node:perf_hooks';
import type { BrowserContext, Page } from 'playwright';
import type { ChatDatabase } from '../db/index.js';
import type { Logger } from '../logger.js';
import type { WeiboMessage, WeiboApiError } from '../weibo/api.js';
import { launchWeiboContext } from '../weibo/browser.js';
import { loadConfig } from '../config.js';
import { ChatDatabase as Database } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { queryPrimaryInfo } from '../weibo/api.js';
import { createPageWeiboGateway } from '../weibo/gateway.js';
import { fetchHistoryPage, type HistoryPageResult } from '../weibo/history-walk.js';
import { linearBackoffMs } from '../utils/backoff.js';
import { minMessageId } from '../utils/message-id.js';
import { gotoWithRetry, sleepInterruptibly } from '../utils/navigation.js';
import { randInt } from '../utils/random.js';
import { persistMessagesAtomically } from '../services/collector/messages.js';
import { renewAccountLeaseWithFence, type LeaseRenewalState } from '../services/collector/account-runtime.js';
import { databaseLogTarget } from '../utils/connection-string.js';
import { requireQueryMessagesCount } from '../weibo/urls.js';
import type { AccountListItem } from '../db/repo/accounts.js';

export type HistoryCrawlerMode = 'simple' | 'full';

const SIMPLE_PAGE_SIZE = 20 satisfies number;
const LOGIN_HELP = 'Log in once with: npm run collector:headed -- --once' satisfies string;
const ACCOUNT_LEASE_TTL_SECONDS: number = Number(process.env.ACCOUNT_LEASE_TTL_SEC || 120);

const DEFAULTS: {
  MIN_DELAY_MS: number;
  MAX_DELAY_MS: number;
  REST_EVERY: number;
  REST_MIN_MS: number;
  REST_MAX_MS: number;
} = {
  MIN_DELAY_MS: 6_000,
  MAX_DELAY_MS: 18_000,
  REST_EVERY: 12,
  REST_MIN_MS: 45_000,
  REST_MAX_MS: 120_000,
};

interface Options {
  account?: string;
  group?: string;
  pageSize: number;
  minDelayMs: number;
  maxDelayMs: number;
  restEvery: number;
  restMinMs: number;
  restMaxMs: number;
  dryRun: boolean;
  headed: boolean;
}

export function historyCrawlerPageSize(
  mode: HistoryCrawlerMode,
  requestedPageSize: number,
  configuredPageSize: number,
): number {
  if (mode === 'simple') return SIMPLE_PAGE_SIZE;
  return requireQueryMessagesCount(
    requestedPageSize > 0 ? requestedPageSize : configuredPageSize,
    'page-size',
  );
}

interface Target {
  accountId: string;
  leaseKey: string;
  profileDir: string;
  groupId: string;
  groupName: string;
}

export interface AccountLeaseHandle {
  leaseKey: string;
  owner: string;
  ttlSeconds: number;
  renew(): Promise<boolean>;
  release(): Promise<void>;
}

export interface LeaseHeartbeatHandle {
  isLeaseHeld(): boolean;
  stop(): Promise<void>;
}

/**
 * Periodically renew an account lease while a long-running CLI history crawl
 * executes (pages + pacing rests easily exceed the 120 s lease TTL). If the
 * lease is stolen or renewal fails past the local TTL window, `onLeaseLost`
 * fires so the crawl stops before another collector reclaims the profile.
 */
export function startAccountLeaseHeartbeat(
  lease: Pick<AccountLeaseHandle, 'leaseKey' | 'ttlSeconds' | 'renew'>,
  options: {
    intervalMs?: number;
    now?: () => number;
    onLeaseLost: (reason: string) => void;
    log?: Logger;
  },
): LeaseHeartbeatHandle {
  const now: () => number = options.now ?? (() => performance.now());
  const ttlMs: number = Math.max(1_000, lease.ttlSeconds * 1000);
  const intervalMs: number = options.intervalMs ?? Math.max(5_000, Math.floor(ttlMs / 4));
  const leaseState: LeaseRenewalState = { leaseHeld: true, lastLeaseOkMonoMs: now() };
  let lostReported: boolean = false;
  let stopped: boolean = false;
  let inFlight: Promise<void> | undefined;

  const markLost = (reason: string): void => {
    leaseState.leaseHeld = false;
    if (lostReported) return;
    lostReported = true;
    options.log?.error({ leaseKey: lease.leaseKey, reason }, 'history crawler account lease lost');
    options.onLeaseLost(reason);
  };

  const tick = (): void => {
    if (stopped || !leaseState.leaseHeld || inFlight) return;
    inFlight = (async () => {
      try {
        const outcome: Awaited<ReturnType<typeof renewAccountLeaseWithFence>> =
          await renewAccountLeaseWithFence(lease.renew, leaseState, ttlMs, now());
        if (outcome.renewed) return;
        if (!leaseState.leaseHeld) {
          markLost(
            outcome.expiredLocally
              ? `lease renewal failed past TTL: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`
              : 'lease was claimed by another worker',
          );
        } else if (outcome.error) {
          options.log?.warn(
            {
              leaseKey: lease.leaseKey,
              err: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
            },
            'history crawler lease renewal error; will retry within TTL',
          );
        }
      } finally {
        inFlight = undefined;
      }
    })();
  };

  const timer: NodeJS.Timeout = setInterval(tick, intervalMs);
  timer.unref?.();

  return {
    isLeaseHeld: () => leaseState.leaseHeld,
    async stop(): Promise<void> {
      stopped = true;
      clearInterval(timer);
      await inFlight?.catch(() => undefined);
    },
  };
}

class StopRequestedError extends Error {
  constructor() {
    super('stop requested');
    this.name = 'StopRequestedError';
  }
}

function createLog(mode: HistoryCrawlerMode): Logger {
  return rootLogger.child({ module: mode === 'full' ? 'history' : 'history-crawl' });
}

export function historyCrawlerLeaseOwner(mode: HistoryCrawlerMode): string {
  return `${hostname()}#${process.pid}:history-crawler:${mode}`;
}

export async function acquireHistoryCrawlerAccountLease(
  db: ChatDatabase,
  target: { accountId: string; leaseKey: string },
  mode: HistoryCrawlerMode,
): Promise<AccountLeaseHandle> {
  const owner: string = historyCrawlerLeaseOwner(mode);
  const acquired: boolean = await db.accounts.acquireAccountLease(
    target.leaseKey,
    owner,
    ACCOUNT_LEASE_TTL_SECONDS,
  );
  if (!acquired) {
    throw new Error(
      `Account ${target.accountId} is currently leased by the collector; stop the collector or wait for the lease to expire before running the history crawler.`,
    );
  }
  return {
    leaseKey: target.leaseKey,
    owner,
    ttlSeconds: ACCOUNT_LEASE_TTL_SECONDS,
    renew: () => db.accounts.renewAccountLease(target.leaseKey, owner, ACCOUNT_LEASE_TTL_SECONDS),
    release: () => db.accounts.releaseAccountLease(target.leaseKey, owner),
  };
}

function getArg(argv: string[], name: string): string | undefined {
  const eq: string | undefined = argv.find((arg) => arg.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const idx: number = argv.indexOf(`--${name}`);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

function parseArgs(argv: string[]): Options {
  return {
    account: getArg(argv, 'account'),
    group: getArg(argv, 'group'),
    pageSize: Number(getArg(argv, 'page-size')) || 0,
    minDelayMs: Number(getArg(argv, 'min-delay')) * 1000 || DEFAULTS.MIN_DELAY_MS,
    maxDelayMs: Number(getArg(argv, 'max-delay')) * 1000 || DEFAULTS.MAX_DELAY_MS,
    restEvery: Number(getArg(argv, 'rest-every')) || DEFAULTS.REST_EVERY,
    restMinMs: Number(getArg(argv, 'rest-min')) * 1000 || DEFAULTS.REST_MIN_MS,
    restMaxMs: Number(getArg(argv, 'rest-max')) * 1000 || DEFAULTS.REST_MAX_MS,
    dryRun: argv.includes('--dry-run'),
    headed: argv.includes('--headed') || argv.includes('--no-headless'),
  };
}

function resolveDatabaseUrl(databaseUrl: string): string {
  let resolved: string = process.env.WEIBO_CHAT_DB_URL || process.env.DATABASE_URL || databaseUrl;
  if (!process.env.WEIBO_CHAT_DB_URL && !process.env.DATABASE_URL) {
    try {
      const parsed: URL = new URL(resolved);
      if (parsed.hostname === 'postgres') {
        parsed.hostname = '127.0.0.1';
        resolved = parsed.toString();
      }
    } catch {
      // Let the DB layer surface invalid connection strings unchanged.
    }
  }
  return resolved;
}

function fmtTime(seconds: number | undefined): string {
  if (!seconds) return '?';
  return new Date(seconds * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

function fmtDate(seconds: number | undefined): string {
  if (!seconds) return '?';
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

function clip(text: string | undefined, max = 48): string {
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function logSampleMessages(log: Logger, pageNo: number, messages: WeiboMessage[]): void {
  if (!messages.length) return;
  const picks: number[] = Array.from(
    new Set(
      [0, Math.floor(messages.length / 2), messages.length - 1].filter(
        (index) => index >= 0 && index < messages.length,
      ),
    ),
  );
  const lines: string[] = picks.map((index) => {
    const message: WeiboMessage = messages[index];
    return `  ${fmtTime(Number(message.time || 0))} ${message.from_user?.screen_name || message.from_uid || 'unknown'}: ${clip(String(message.content || ''))}`;
  });
  log.info({ pageNo, samples: lines.join('\n') }, 'history page samples');
}

/**
 * Persist one history page through the same ingest module the collector uses —
 * one transaction covers the message upserts and the oldest-mid cursor advance.
 * 'silent-bulk' keeps the CLI's policy: rows are never alert-eligible and never
 * enter the matcher outbox (a mass import must not flood alert_events).
 */
async function persistPage(
  db: ChatDatabase,
  target: Target,
  messages: WeiboMessage[],
  previousCursor: string,
): Promise<{ saved: number; oldestMid?: string }> {
  const result: Awaited<ReturnType<typeof persistMessagesAtomically>> = await persistMessagesAtomically(
    db,
    { accountId: target.accountId, id: target.groupId, name: target.groupName },
    messages,
    undefined,
    'backfill',
    async (tx, persisted) => {
      if (persisted.oldestMid && persisted.oldestMid !== previousCursor) {
        await tx.groups.advanceOldestMid(target.accountId, target.groupId, persisted.oldestMid, {
          touchLastHistoryAt: true,
        });
      }
    },
    { alertPolicy: 'silent-bulk' },
  );
  return { saved: result.saved, oldestMid: result.oldestMid };
}

async function resolveTarget(db: ChatDatabase, opts: Options, mode: HistoryCrawlerMode): Promise<Target> {
  const accounts: Awaited<ReturnType<typeof db.accounts.listAccounts>> = await db.accounts.listAccounts();
  const account: AccountListItem | undefined = accounts.find((row) => {
    if (!opts.account) return true;
    return [row.accountId, row.configId, row.label, row.screenName]
      .filter((value) => value != null)
      .some((value) => {
        const text: string = String(value);
        return text === opts.account || text.includes(opts.account!);
      });
  });
  if (!account) {
    const available: string =
      accounts.map((row) => `${row.accountId}${row.label ? ` (${row.label})` : ''}`).join(', ') || '(none)';
    throw new Error(
      `Could not resolve account "${opts.account ?? ''}" from the database. Available: ${available}`,
    );
  }

  const accountId: string = String(account.accountId);
  const groups: { groupId: string; name: string }[] =
    mode === 'simple'
      ? (await db.groups.trackedGroups(accountId)).map((group) => ({
          groupId: group.groupId,
          name: group.name,
        }))
      : (await db.groups.listGroups(accountId)).map((group) => ({
          groupId: String(group.groupId),
          name: String(group.name ?? group.groupId),
        }));
  if (!groups.length)
    throw new Error(`No ${mode === 'simple' ? 'tracked ' : ''}groups for account ${accountId}.`);

  const group: { groupId: string; name: string } | undefined = groups.find((row) => {
    if (!opts.group) return true;
    return row.groupId === opts.group || row.name === opts.group || row.name.includes(opts.group);
  });
  if (!group) {
    const available: string = groups.map((row) => `${row.groupId} (${row.name})`).join(', ') || '(none)';
    throw new Error(
      `Could not resolve group "${opts.group ?? ''}" from the database. Available: ${available}`,
    );
  }

  return {
    accountId,
    leaseKey: String(account.configId || account.accountId),
    profileDir: String(account.profileDir || `.weibo-profile-${accountId}`),
    groupId: group.groupId,
    groupName: group.name,
  };
}

async function prepareSimpleSession(
  db: ChatDatabase,
  config: ReturnType<typeof loadConfig>,
  target: Target,
  context: BrowserContext,
  page: Page,
  log: Logger,
): Promise<void> {
  const accountRow: Record<string, unknown> | undefined = await db.accounts.getAccount(target.accountId);
  if (accountRow?.cookiesJson) {
    try {
      const cookies = JSON.parse(String(accountRow.cookiesJson)) as Array<Record<string, unknown>>;
      if (cookies.length > 0) {
        await context.addCookies(cookies as unknown as Parameters<BrowserContext['addCookies']>[0]);
        log.info({ count: cookies.length }, 'cookies loaded from DB');
      }
    } catch (error: unknown) {
      log.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'failed to parse DB cookies, falling back to profile',
      );
    }
  }

  await gotoWithRetry(page, config.chatUrl, 6, 'history-crawl');
  for (let attempt: number = 0; attempt < 15; attempt += 1) {
    try {
      const primary: Awaited<ReturnType<typeof queryPrimaryInfo>> = await queryPrimaryInfo(page);
      if (primary?.profile?.id != null) return;
    } catch {
      // SPA may still be loading.
    }
    if (attempt === 14) {
      log.error(LOGIN_HELP);
      throw new Error('Session invalid. Run collector:headed to log in first.');
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

async function prepareFullSession(
  config: ReturnType<typeof loadConfig>,
  page: Page,
  shouldStop: () => boolean,
): Promise<void> {
  const origin: string = new URL(config.chatUrl).origin;
  await gotoWithRetry(page, `${origin}/robots.txt`, 6, 'history', shouldStop);
}

function handleMalformedAuthError(error: WeiboApiError, log: Logger): never {
  log.error({ err: error.message }, 'session invalid for history crawl');
  log.error(LOGIN_HELP);
  process.exitCode = 2;
  throw error;
}

export async function runHistoryCrawler(
  mode: HistoryCrawlerMode,
  argv = process.argv.slice(2),
): Promise<void> {
  const opts: Options = parseArgs(argv);
  const config: ReturnType<typeof loadConfig> = loadConfig();
  const log: Logger = createLog(mode);
  const shouldStop: { value: boolean } = { value: false };

  if (opts.headed) config.headless = false;
  const pageSize: number = historyCrawlerPageSize(mode, opts.pageSize, config.queryCount);

  const databaseUrl: string = resolveDatabaseUrl(config.databaseUrl);
  log.info({ databaseUrl: databaseLogTarget(databaseUrl) }, 'connecting');
  const db: ChatDatabase = await Database.open(databaseUrl);
  const target: Target = await resolveTarget(db, opts, mode);

  const state: Awaited<ReturnType<typeof db.groups.getState>> = await db.groups.getState(
    target.accountId,
    target.groupId,
  );
  let maxMid: string =
    mode === 'full'
      ? state.oldestMid || (await db.messages.oldestMessageId(target.accountId, target.groupId)) || '0'
      : (await db.messages.oldestMessageId(target.accountId, target.groupId)) || '0';

  if (mode === 'simple') {
    const total: number =
      (await db.groups.listGroups(target.accountId))
        .filter((row) => String(row.groupId) === target.groupId)
        .map((row) => Number(row.messageCount ?? 0))[0] ?? 0;
    log.info(
      {
        accountId: target.accountId,
        groupId: target.groupId,
        groupName: target.groupName,
        oldestMid: maxMid,
        totalMessages: total,
      },
      'history crawl status',
    );
    console.log('');
    console.log('════════════════════════════════════════════');
    console.log(`  Account : ${target.accountId}`);
    console.log(`  Group   : ${target.groupName} (${target.groupId})`);
    console.log(`  Total   : ${total} messages in DB`);
    console.log(`  Cursor  : ${maxMid === '0' ? '(fresh)' : maxMid}`);
    console.log(
      `  Pacing  : ${opts.minDelayMs / 1000}–${opts.maxDelayMs / 1000}s / page, rest ${opts.restMinMs / 1000}–${opts.restMaxMs / 1000}s every ~${opts.restEvery} pages`,
    );
    console.log(`  Page    : ${pageSize} messages / request`);
    console.log('  Stop    : Ctrl+C (finishes current page, then exits)');
    console.log('════════════════════════════════════════════');
    console.log('');
    if (opts.dryRun) {
      log.info('--dry-run: exiting');
      await db.close();
      return;
    }
  } else {
    log.info(
      {
        accountId: target.accountId,
        groupName: target.groupName,
        groupId: target.groupId,
        pacing: `${opts.minDelayMs / 1000}–${opts.maxDelayMs / 1000}s/page`,
        rest: `~${opts.restMinMs / 1000}–${opts.restMaxMs / 1000}s every ~${opts.restEvery} pages`,
        pageSize,
        oldestMid: maxMid,
        fresh: maxMid === '0',
      },
      'history crawler started',
    );
  }

  const onSignal = (signal: string): void => {
    if (shouldStop.value) return;
    shouldStop.value = true;
    log.info({ signal }, 'signal received — finishing current page then exiting');
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  let context: BrowserContext | undefined;
  let accountLease: AccountLeaseHandle | undefined;
  let leaseHeartbeat: LeaseHeartbeatHandle | undefined;
  let totalSaved: number = 0;
  let totalFetched: number = 0;
  let pageNo: number = 0;
  let consecutiveErrors: number = 0;
  let pagesSinceRest: number = 0;
  let nextRestAt: number = randInt(Math.max(3, opts.restEvery - 4), opts.restEvery + 4);
  let lastLoggedDate: string | undefined;

  try {
    accountLease = await acquireHistoryCrawlerAccountLease(db, target, mode);
    leaseHeartbeat = startAccountLeaseHeartbeat(accountLease, {
      log,
      onLeaseLost: () => {
        shouldStop.value = true;
      },
    });
    context = await launchWeiboContext(config, target.profileDir, undefined, {
      terminateProfileLockOwner: true,
    });
    const page: Page = context.pages()[0] ?? (await context.newPage());
    if (mode === 'simple') await prepareSimpleSession(db, config, target, context, page, log);
    else await prepareFullSession(config, page, () => shouldStop.value);
    const gateway: ReturnType<typeof createPageWeiboGateway> = createPageWeiboGateway(page);

    while (!shouldStop.value) {
      let historyPage: HistoryPageResult;
      try {
        historyPage = await fetchHistoryPage(gateway, target.groupId, maxMid, pageSize, {
          beforeRetry: async () => {
            log.info(
              mode === 'simple'
                ? 'empty page — retrying with count=30'
                : 'empty page — attempting one more fetch of 30 messages',
            );
            const delayMs: number =
              mode === 'simple' ? randInt(2_000, 6_000) : randInt(opts.minDelayMs, opts.maxDelayMs);
            if (!(await sleepInterruptibly(delayMs, () => shouldStop.value))) throw new StopRequestedError();
          },
        });
        consecutiveErrors = 0;
      } catch (error: unknown) {
        if (error instanceof StopRequestedError) break;
        if (
          (error as WeiboApiError).name === 'WeiboApiError' &&
          (error as WeiboApiError).code === 'malformed'
        ) {
          handleMalformedAuthError(error as WeiboApiError, log);
        }
        consecutiveErrors += 1;
        const backoffMs: number = linearBackoffMs(15_000, consecutiveErrors, 90_000);
        log.warn(
          { consecutiveErrors, err: error instanceof Error ? error.message : String(error), backoffMs },
          'fetch error — backing off',
        );
        if (consecutiveErrors >= 5) {
          log.error(
            mode === 'simple'
              ? 'too many consecutive errors — stopping'
              : 'too many consecutive errors — stopping. Re-run later to resume.',
          );
          break;
        }
        if (!(await sleepInterruptibly(backoffMs, () => shouldStop.value))) break;
        continue;
      }

      if (!historyPage.messages.length) {
        log.info(
          mode === 'simple'
            ? 'no more messages — history fully crawled!'
            : 'no more messages — history fully crawled for this group',
        );
        break;
      }

      const persisted: Awaited<ReturnType<typeof persistPage>> = await persistPage(
        db,
        target,
        historyPage.messages,
        maxMid,
      );
      const saved: number = persisted.saved;
      const oldestMid: string | undefined =
        persisted.oldestMid ??
        historyPage.oldestMid ??
        minMessageId(historyPage.messages.map((message) => message.id));
      const times: number[] = historyPage.messages
        .map((message) => Number(message.time || 0))
        .filter((value) => value > 0);
      const oldestTime: number | undefined = times.length ? Math.min(...times) : undefined;
      const newestTime: number | undefined = times.length ? Math.max(...times) : undefined;

      totalFetched += historyPage.messages.length;
      totalSaved += saved;
      pageNo += 1;
      pagesSinceRest += 1;

      log.info(
        {
          pageNo,
          fetched: historyPage.messages.length,
          saved,
          oldestMid,
          range: `${fmtTime(newestTime)}${mode === 'simple' ? ' → ' : ' -> '}${fmtTime(oldestTime)}`,
          totalSaved,
        },
        mode === 'simple' ? 'page complete' : 'history page complete',
      );

      if (mode === 'full') {
        const currentDate: string = fmtDate(oldestTime);
        const shouldLogSamples: boolean = pageNo === 1 || pageNo % 10 === 0 || currentDate !== lastLoggedDate;
        if (shouldLogSamples) {
          const reason: string =
            pageNo === 1 ? 'start' : currentDate !== lastLoggedDate ? `date=${currentDate}` : 'interval';
          log.info({ reason, pageNo }, 'sample log');
          logSampleMessages(log, pageNo, historyPage.messages);
        }
        lastLoggedDate = currentDate;
      }

      if (!oldestMid || oldestMid === maxMid) {
        log.info(
          mode === 'simple'
            ? 'reached the earliest available message — history fully crawled'
            : 'reached the earliest available message — history fully crawled',
        );
        await db.groups.advanceOldestMid(target.accountId, target.groupId, oldestMid ?? maxMid, {
          touchLastHistoryAt: true,
        });
        break;
      }

      // Cursor advance already happened inside the persist transaction.
      maxMid = oldestMid;

      if (shouldStop.value) break;

      if (pagesSinceRest >= nextRestAt) {
        const restMs: number = randInt(opts.restMinMs, opts.restMaxMs);
        log.info({ restSeconds: Math.round(restMs / 1000) }, 'taking a pacing break');
        if (!(await sleepInterruptibly(restMs, () => shouldStop.value))) break;
        pagesSinceRest = 0;
        nextRestAt = randInt(Math.max(3, opts.restEvery - 4), opts.restEvery + 4);
      } else {
        if (!(await sleepInterruptibly(randInt(opts.minDelayMs, opts.maxDelayMs), () => shouldStop.value)))
          break;
      }
    }
  } finally {
    log.info(
      { pageNo, totalSaved, totalFetched, cursorMid: maxMid },
      mode === 'simple' ? 'history crawl finished' : 'history crawl done',
    );
    await leaseHeartbeat?.stop().catch(() => undefined);
    await context?.close().catch(() => undefined);
    if (!leaseHeartbeat || leaseHeartbeat.isLeaseHeld()) {
      await accountLease?.release().catch(() => undefined);
    }
    await db.close();
  }
}
