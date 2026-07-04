/**
 * Slow, patient history crawler — walks backwards from the oldest known message.
 *
 * Usage:
 *   npm run history              # auto-picks first account + group
 *   npm run history -- --dry-run # show what would happen without crawling
 *
 * Pacing options (values in seconds; --rest-every in pages):
 *   --min-delay 2   --max-delay 5   # 2-5s between pages (default: 6-18s)
 *   --rest-every 8  --rest-min 20  --rest-max 40  # break every ~8 pages
 *
 * Ctrl+C stops cleanly — the cursor is persisted after every page, so the next
 * run resumes exactly where it left off.
 */
import type { BrowserContext, Page } from 'playwright';
import { launchWeiboContext } from '../weibo/browser.js';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger, type Logger } from '../logger.js';
import { queryGroupMessages, queryPrimaryInfo, WeiboApiError } from '../weibo/api.js';
import { linearBackoffMs } from '../utils/backoff.js';
import { minMessageId } from '../utils/message-id.js';
import { gotoWithRetry, sleepInterruptibly } from '../utils/navigation.js';
import { randInt } from '../utils/random.js';
import { persistBatch } from '../weibo/persist.js';

const log: Logger = rootLogger.child({ module: 'history-crawl' });
const LOGIN_HELP = 'Log in once with: npm run collector:headed -- --once --no-history';

// ── Config ─────────────────────────────────────────────────────────────────────

const PAGE_SIZE = 20;         // messages per request

const DEFAULTS = {
  MIN_DELAY_MS: 6_000,       // min wait between pages
  MAX_DELAY_MS: 18_000,      // max wait between pages
  REST_EVERY: 12,            // pages between longer breaks
  REST_MIN_MS: 45_000,
  REST_MAX_MS: 120_000,
};

function fmtTime(seconds: number | undefined): string {
  if (!seconds) return '?';
  return new Date(seconds * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

// ── CLI args ────────────────────────────────────────────────────────────────────

function getArg(name: string): string | undefined {
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

// ── Main ───────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const noHeadless = process.argv.includes('--no-headless') || process.argv.includes('--headed');
  const cliAccount = getArg('account');
  const cliGroup = getArg('group');

  // ── Pacing overrides ─────────────────────────────────────────────────────────
  const minDelay  = Number(getArg('min-delay'))  * 1000 || DEFAULTS.MIN_DELAY_MS;
  const maxDelay  = Number(getArg('max-delay'))  * 1000 || DEFAULTS.MAX_DELAY_MS;
  const restEvery = Number(getArg('rest-every'))         || DEFAULTS.REST_EVERY;
  const restMin   = Number(getArg('rest-min'))   * 1000 || DEFAULTS.REST_MIN_MS;
  const restMax   = Number(getArg('rest-max'))   * 1000 || DEFAULTS.REST_MAX_MS;

  const config = loadConfig();
  if (noHeadless) config.headless = false;

  // When running outside Docker, the config's databaseUrl may point to a
  // container hostname (e.g. "postgres") that doesn't resolve from the host.
  // Allow overriding via environment variable, or auto-rewrite postgres → 127.0.0.1.
  let databaseUrl = process.env.WEIBO_CHAT_DB_URL
    || process.env.DATABASE_URL
    || config.databaseUrl;
  if (!process.env.WEIBO_CHAT_DB_URL && !process.env.DATABASE_URL) {
    try { new URL(databaseUrl); } catch { /* let it fail at connect time */ }
    const u = new URL(databaseUrl);
    if (u.hostname === 'postgres') {
      u.hostname = '127.0.0.1';
      databaseUrl = u.toString();
    }
  }

  log.info({ databaseUrl }, 'connecting');

  const db = await ChatDatabase.open(databaseUrl);

  // ── Resolve account ─────────────────────────────────────────────────────────
  const accounts = await db.accounts.listAccounts();
  let accountId: string;
  let accountProfileDir = config.profileDir;
  if (cliAccount) {
    const match = accounts.find((r) =>
      String(r.accountId) === cliAccount ||
      String(r.screenName || '') === cliAccount ||
      String(r.label || '') === cliAccount,
    );
    if (!match) throw new Error(`Account "${cliAccount}" not found. Available: ${accounts.map((r) => `${r.accountId} (${r.screenName || r.label})`).join(', ')}`);
    accountId = String(match.accountId);
    accountProfileDir = String(match.profileDir || accountProfileDir);
  } else {
    const first = accounts[0];
    accountId = String(first?.accountId ?? '');
    accountProfileDir = String(first?.profileDir || accountProfileDir);
  }
  if (!accountId) throw new Error('No accounts in database. Run collector first.');

  // ── Resolve group ───────────────────────────────────────────────────────────
  const tracked = await db.groups.trackedGroups(accountId);
  if (!tracked.length) throw new Error(`No tracked groups for account ${accountId}.`);

  let group = tracked[0];
  if (cliGroup) {
    const match = tracked.find((g) =>
      g.groupId === cliGroup ||
      g.name === cliGroup ||
      g.name.includes(cliGroup),
    );
    if (!match) throw new Error(`Group "${cliGroup}" not found for account ${accountId}. Available: ${tracked.map((g) => `${g.groupId} (${g.name})`).join(', ')}`);
    group = match;
  }
  const groupId = group.groupId;
  const groupName = group.name;

  // ── Show status ────────────────────────────────────────────────────────────
  const oldest = await db.messages.oldestMessageId(accountId, groupId) || '0';
  const total = (await db.groups.listGroups(accountId))
    .filter((r) => String(r.groupId) === groupId)
    .map((r) => Number(r.messageCount ?? 0))[0] ?? 0;

  log.info({
    accountId, groupId, groupName, oldestMid: oldest,
    totalMessages: total,
  }, 'history crawl status');

  console.log('');
  console.log('════════════════════════════════════════════');
  console.log(`  Account : ${accountId}`);
  console.log(`  Group   : ${groupName} (${groupId})`);
  console.log(`  Total   : ${total} messages in DB`);
  console.log(`  Cursor  : ${oldest === '0' ? '(fresh)' : oldest}`);
  console.log(`  Pacing  : ${minDelay / 1000}–${maxDelay / 1000}s / page, rest ${restMin / 1000}–${restMax / 1000}s every ~${restEvery} pages`);
  console.log(`  Page    : ${PAGE_SIZE} messages / request`);
  console.log('  Stop    : Ctrl+C (finishes current page, then exits)');
  console.log('════════════════════════════════════════════');
  console.log('');

  if (dryRun) {
    log.info('--dry-run: exiting');
    await db.close();
    return;
  }

  // ── Launch browser & inject cookies from DB ──────────────────────────────────
  const context: BrowserContext = await launchWeiboContext(config, accountProfileDir);
  const page: Page = context.pages()[0] ?? (await context.newPage());

  // Load cookies synced by the collector from the database. The local profile
  // directory may have stale cookies (especially when the collector runs in
  // Docker with a separate profile), but the collector syncs live cookies to
  // the DB on every poll cycle. Injecting them into the browser context lets
  // us make authenticated API calls immediately.
  const accountRow = await db.accounts.getAccount(accountId);
  if (accountRow?.cookiesJson) {
    try {
      const cookies = JSON.parse(String(accountRow.cookiesJson)) as Array<Record<string, unknown>>;
      if (cookies.length > 0) {
        await context.addCookies(cookies as unknown as Parameters<BrowserContext['addCookies']>[0]);
        log.info({ count: cookies.length }, 'cookies loaded from DB');
      }
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, 'failed to parse DB cookies, falling back to profile');
    }
  }

  // Navigate to the chat SPA so its JavaScript can refresh session tokens.
  await gotoWithRetry(page, config.chatUrl, 6, 'history-crawl');

  // Cross-check session validity with a real API call.
  // Body text alone can show cached UI even with expired cookies.
  for (let i = 0; i < 15; i += 1) {
    try {
      const primary = await queryPrimaryInfo(page);
      if (primary?.profile?.id != null) break;
    } catch {
      // SPA may still be loading — retry
    }
    if (i === 14) {
      log.error('Log in once with: npm run collector:headed -- --once --no-history');
      throw new Error('Session invalid. Run collector:headed to log in first.');
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  log.info('session verified — starting history crawl');

  let maxMid = oldest;        // cursor: we query messages older than this
  let totalSaved = 0;
  let totalFetched = 0;
  let pageNo = 0;
  let consecutiveErrors = 0;
  let pagesSinceRest = 0;
  let nextRestAt = randInt(Math.max(3, restEvery - 4), restEvery + 4);

  // ── Ctrl+C handler ─────────────────────────────────────────────────────────
  let stopping = false;
  const onSignal = (sig: string): void => {
    if (stopping) return;
    stopping = true;
    log.info({ signal: sig }, 'signal received — finishing current page then exiting');
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  try {
    while (!stopping) {
      // ── Fetch one page ───────────────────────────────────────────────────
      let messages: Awaited<ReturnType<typeof queryGroupMessages>>['messages'];
      try {
        const result = await queryGroupMessages(page, groupId, maxMid, PAGE_SIZE);
        messages = result.messages || [];
        consecutiveErrors = 0;
      } catch (error) {
        if (error instanceof WeiboApiError && error.code === 'malformed') {
          log.error({ err: error.message }, 'session invalid for history crawl');
          log.error(LOGIN_HELP);
          process.exitCode = 2;
          return;
        }
        consecutiveErrors += 1;
        const backoff = linearBackoffMs(15_000, consecutiveErrors, 90_000);
        log.warn({ consecutiveErrors, err: error instanceof Error ? error.message : String(error), backoffMs: backoff }, 'fetch error — backing off');
        if (consecutiveErrors >= 5) {
          log.error('too many consecutive errors — stopping');
          break;
        }
        if (!(await sleepInterruptibly(backoff, () => stopping))) break;
        continue;
      }

      if (!messages.length) {
        // Sometimes Weibo returns empty at a cursor that still has more data
        // when queried with a different size. Try 30 as a fallback.
        log.info('empty page — retrying with count=30');
        if (!(await sleepInterruptibly(randInt(2_000, 6_000), () => stopping))) break;
        try {
          const retry = await queryGroupMessages(page, groupId, maxMid, 30);
          messages = retry.messages || [];
        } catch (retryErr) {
          if (retryErr instanceof WeiboApiError && retryErr.code === 'malformed') {
            log.error({ err: retryErr.message }, 'session invalid for history crawl');
            log.error(LOGIN_HELP);
            process.exitCode = 2;
            return;
          }
          log.warn({ err: retryErr instanceof Error ? retryErr.message : String(retryErr) }, 'retry fetch failed');
        }
        if (!messages.length) {
          log.info('no more messages — history fully crawled!');
          break;
        }
      }

      // ── Persist ──────────────────────────────────────────────────────────
      const p = await persistBatch(db, accountId, groupId, messages, { source: 'backfill', alertEligible: false });
      const oldestMid = minMessageId(messages.map((m) => String(m.id)));
      const times = messages.map((m) => Number(m.time || 0)).filter((n) => n > 0);
      const oldestTime = times.length ? Math.min(...times) : undefined;
      const newestTime = times.length ? Math.max(...times) : undefined;

      totalFetched += messages.length;
      totalSaved += p.saved;
      pageNo += 1;
      pagesSinceRest += 1;

      log.info({
        pageNo, fetched: messages.length, saved: p.saved, oldestMid,
        range: `${fmtTime(newestTime)} → ${fmtTime(oldestTime)}`,
        totalSaved,
      }, 'page complete');

      // ── Save cursor ──────────────────────────────────────────────────────
      if (!oldestMid || oldestMid === maxMid) {
        log.info('reached the earliest available message — history fully crawled');
        await db.groups.updateState(accountId, groupId, { oldestMid: oldestMid ?? maxMid, lastHistoryAt: Math.floor(Date.now() / 1000) });
        break;
      }
      maxMid = oldestMid;
      await db.groups.updateState(accountId, groupId, { oldestMid: oldestMid, lastHistoryAt: Math.floor(Date.now() / 1000) });

      if (stopping) break;

      // ── Pace ─────────────────────────────────────────────────────────────
      if (pagesSinceRest >= nextRestAt) {
        const rest = randInt(restMin, restMax);
        log.info({ restSeconds: Math.round(rest / 1000) }, 'taking a pacing break');
        if (!(await sleepInterruptibly(rest, () => stopping))) break;
        pagesSinceRest = 0;
        nextRestAt = randInt(Math.max(3, restEvery - 4), restEvery + 4);
      } else {
        if (!(await sleepInterruptibly(randInt(minDelay, maxDelay), () => stopping))) break;
      }
    }
  } finally {
    log.info({ pageNo, totalSaved, cursorMid: maxMid }, 'history crawl finished');
    await context?.close().catch(() => undefined);
    await db.close();
  }
}

main().catch((error) => {
  const msg = error instanceof Error ? error.message : String(error);
  const cause = (error instanceof Error ? (error as { cause?: unknown }).cause : undefined);
  const causeMsg = cause instanceof Error ? cause.message : (cause != null ? String(cause) : undefined);
  log.fatal({ err: msg, cause: causeMsg }, 'history crawler crashed');
  process.exit(1);
});
