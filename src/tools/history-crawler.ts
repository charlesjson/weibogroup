/**
 * Slow, resumable group message-history crawler.
 *
 * Walks one group's chat history backwards (oldest-ward), one page at a time,
 * with human-like randomized pauses to avoid tripping Weibo's anti-bot limits.
 * The backward cursor is persisted in `crawl_state.oldest_mid` after every page,
 * so each run automatically resumes where the previous one stopped. Runs until
 * the history is exhausted or you stop it (Ctrl+C / SIGTERM).
 *
 * Usage:
 *   npm run history -- --account <id|label> --group <id|name> [options]
 *
 * See HISTORY_CRAWLER.md for full documentation.
 */
import type { BrowserContext, Page } from 'playwright';
import { launchWeiboContext } from '../weibo/browser.js';
import { loadConfig, type AppConfig, type AccountConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger, type Logger } from '../logger.js';
import { queryGroupMessages, type WeiboMessage } from '../weibo/api.js';
import { gotoWithRetry } from '../utils/navigation.js';
import { minMessageId } from '../utils/message-id.js';
import { persistBatch } from '../weibo/persist.js';

const log: Logger = rootLogger.child({ module: 'history' });

interface Options {
  account?: string;
  group?: string;
  minDelayMs: number;
  maxDelayMs: number;
  pageSize: number;
  restEvery: number;
  restMinMs: number;
  restMaxMs: number;
}

const control = { stopping: false };

function parseArgs(argv: string[]): Options {
  const get = (key: string): string | undefined => {
    const eq = argv.find((a) => a.startsWith(`--${key}=`));
    if (eq) return eq.slice(key.length + 3);
    const idx = argv.indexOf(`--${key}`);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  const num = (key: string, fallback: number): number => {
    const v = get(key);
    const n = v == null ? NaN : Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  // Delays are given in seconds on the CLI (human-friendly), stored as ms.
  return {
    account: get('account'),
    group: get('group'),
    minDelayMs: num('min-delay', 6) * 1000,
    maxDelayMs: num('max-delay', 18) * 1000,
    pageSize: num('page-size', 0),
    restEvery: num('rest-every', 12),
    restMinMs: num('rest-min', 45) * 1000,
    restMaxMs: num('rest-max', 120) * 1000,
  };
}

function randInt(min: number, max: number): number {
  if (max <= min) return min;
  return Math.floor(min + Math.random() * (max - min + 1));
}

/** Sleep that resolves early when a stop is requested. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = (): void => {
      if (control.stopping || Date.now() - start >= ms) {
        resolve();
        return;
      }
      setTimeout(tick, Math.min(250, ms));
    };
    tick();
  });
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

function logSampleMessages(pageNo: number, messages: WeiboMessage[]): void {
  if (!messages.length) return;
  const picks = Array.from(
    new Set(
      [0, Math.floor(messages.length / 2), messages.length - 1]
        .filter((i) => i >= 0 && i < messages.length),
    ),
  );
  const lines: string[] = [];
  for (const idx of picks) {
    const msg = messages[idx];
    lines.push(
      `  ${fmtTime(Number(msg.time || 0))} ${msg.from_user?.screen_name || msg.from_uid || 'unknown'}: ` +
        `${clip(String(msg.content || ''))}`,
    );
  }
  log.info({ pageNo, samples: lines.join('\n') }, 'history page samples');
}

/** Persist one page of messages via the shared batch helper.
 *  Deliberately does NOT fetch fid/image metadata (that would add requests to the
 *  rate-limited upload API); the viewer fetches images lazily on demand. */
async function persistPage(db: ChatDatabase, accountId: string, groupId: string, messages: WeiboMessage[]): Promise<number> {
  return (await persistBatch(db, accountId, groupId, messages, { source: 'backfill', alertEligible: false })).saved;
}

interface Target {
  accountId: string;
  profileDir: string;
  groupId: string;
  groupName: string;
}

async function resolveTarget(db: ChatDatabase, config: AppConfig, opts: Options): Promise<Target> {
  // Resolve the account from config (config carries the real profileDir; the DB
  // row may hold a container path). Match by config id or label, else first.
  const accountMatch = (a: AccountConfig): boolean =>
    !opts.account || a.id === opts.account || a.label === opts.account;
  const configAccount = config.accounts.find(accountMatch) ?? config.accounts[0];
  if (!configAccount) throw new Error('No accounts configured. Check your config file.');

  const dbAccount = await db.accounts.getAccountByConfigId(configAccount.id);
  const accountId = dbAccount ? String(dbAccount.accountId) : configAccount.id;

  // Resolve the group from the DB (id, exact name, or substring), falling back
  // to the account's configured target groups.
  const dbGroups = await db.groups.listGroups(accountId);
  const matchGroup = (g: Record<string, unknown>): boolean => {
    if (!opts.group) return false;
    const id = String(g.groupId);
    const name = String(g.name ?? '');
    return id === opts.group || name === opts.group || name.includes(opts.group);
  };
  let group = opts.group ? dbGroups.find(matchGroup) : dbGroups[0];

  if (!group) {
    const cfgGroup = (configAccount.targetGroups || []).find(
      (g) => !opts.group || g.id === opts.group || g.name === opts.group || g.name.includes(opts.group),
    ) ?? configAccount.targetGroups?.[0];
    if (cfgGroup?.id) group = { groupId: cfgGroup.id, name: cfgGroup.name } as Record<string, unknown>;
  }
  if (!group) {
    const available = dbGroups.map((g) => `${g.groupId} (${g.name})`).join(', ') || '(none)';
    throw new Error(`Could not resolve group "${opts.group ?? ''}". Available: ${available}`);
  }

  return {
    accountId,
    profileDir: configAccount.profileDir,
    groupId: String(group.groupId),
    groupName: String(group.name ?? group.groupId),
  };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const pageSize = opts.pageSize > 0 ? opts.pageSize : config.queryCount;

  const db = await ChatDatabase.open(config.databaseUrl);
  const target = await resolveTarget(db, config, opts);

  log.info({
    accountId: target.accountId,
    groupName: target.groupName,
    groupId: target.groupId,
    pacing: `${opts.minDelayMs / 1000}–${opts.maxDelayMs / 1000}s/page`,
    rest: `~${opts.restMinMs / 1000}–${opts.restMaxMs / 1000}s every ~${opts.restEvery} pages`,
    pageSize,
  }, 'history crawler started');

  // Resume cursor: last persisted oldest mid, else the oldest message we already
  // have, else '0' (newest). '0' means "start from the newest and walk back".
  const state = await db.groups.getState(target.accountId, target.groupId);
  let maxMid = state.oldestMid || await db.messages.oldestMessageId(target.accountId, target.groupId) || '0';
  log.info({ oldestMid: maxMid, fresh: maxMid === '0' }, 'resuming crawl');

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      if (control.stopping) return;
      control.stopping = true;
      log.info({ signal: sig }, 'signal received — finishing current page and shutting down');
    });
  }

  let context: BrowserContext | undefined;
  let totalSaved = 0;
  let totalFetched = 0;
  let pageNo = 0;
  let consecutiveErrors = 0;
  let pagesSinceRest = 0;
  let nextRestAt = randInt(Math.max(3, opts.restEvery - 4), opts.restEvery + 4);
  let lastLoggedDate: string | undefined;

  try {
    context = await launchWeiboContext(config, target.profileDir);
    const page = context.pages()[0] ?? (await context.newPage());
    // Establish api.weibo.com origin so the in-page fetch carries session cookies,
    // without loading the chat SPA (which would start a realtime IM session).
    const origin = new URL(config.chatUrl).origin;
    await gotoWithRetry(page, `${origin}/robots.txt`, 6, 'history', () => control.stopping);

    while (!control.stopping) {
      let messages: WeiboMessage[];
      try {
        const result = await queryGroupMessages(page, target.groupId, maxMid, pageSize);
        messages = result.messages || [];
        if (!Array.isArray(result.messages)) {
          log.error({ payload: JSON.stringify(result) }, 'unexpected query_messages payload');
          // No messages array → almost always not logged in / session expired.
          if (pageNo === 0) {
            log.error('API returned no messages array — the session is likely not logged in. Log in once with: npm run collector:headed -- --once --no-history');
            break;
          }
          throw new Error('missing messages array (possible throttle)');
        }
        consecutiveErrors = 0;
      } catch (error) {
        consecutiveErrors += 1;
        const backoff = Math.min(15000 * consecutiveErrors, 90000);
        log.warn({ consecutiveErrors, err: error instanceof Error ? error.message : String(error), backoffMs: backoff }, 'fetch error — backing off');
        if (consecutiveErrors >= 5) {
          log.error({ consecutiveErrors }, 'too many consecutive errors — stopping. Re-run later to resume.');
          break;
        }
        await sleep(backoff);
        continue;
      }

      if (!messages.length) {
        // Weibo sometimes signals "no earlier messages" at a cursor that still has
        // records reachable with a smaller, fixed-size request. Try once more with
        // exactly 30 messages before concluding the history is truly exhausted.
        log.info('empty page — attempting one more fetch of 30 messages');
        await sleep(randInt(opts.minDelayMs, opts.maxDelayMs));
        let retryMessages: WeiboMessage[] = [];
        try {
          const retryResult = await queryGroupMessages(page, target.groupId, maxMid, 30);
          retryMessages = retryResult.messages || [];
        } catch (retryError) {
          log.warn({ err: retryError instanceof Error ? retryError.message : String(retryError) }, 'retry fetch failed');
        }
        if (!retryMessages.length) {
          log.info('no more messages — history fully crawled for this group');
          break;
        }
        messages = retryMessages;
      }

      const saved = await persistPage(db, target.accountId, target.groupId, messages);
      const oldest = minMessageId(messages.map((m) => m.id));
      const pageTimes = messages.map((m) => Number(m.time || 0)).filter((n) => n > 0);
      const oldestTime = pageTimes.length ? Math.min(...pageTimes) : undefined;
      const newestTime = pageTimes.length ? Math.max(...pageTimes) : undefined;
      totalFetched += messages.length;
      totalSaved += saved;
      pageNo += 1;
      pagesSinceRest += 1;

      log.info({
        pageNo, fetched: messages.length, saved, oldest,
        range: `${fmtTime(newestTime)} -> ${fmtTime(oldestTime)}`,
        totalSaved,
      }, 'history page complete');

      const currentDate = fmtDate(oldestTime);
      const shouldLogSamples = pageNo === 1 || pageNo % 10 === 0 || currentDate !== lastLoggedDate;
      if (shouldLogSamples) {
        const reason = pageNo === 1 ? 'start' : currentDate !== lastLoggedDate ? `date=${currentDate}` : 'interval';
        log.info({ reason, pageNo }, 'sample log');
        logSampleMessages(pageNo, messages);
      }
      lastLoggedDate = currentDate;

      // Reached the bottom: no older page available.
      if (!oldest || oldest === maxMid) {
        log.info('reached the earliest available message — history fully crawled');
        await db.groups.updateState(target.accountId, target.groupId, { oldestMid: oldest ?? maxMid, lastHistoryAt: Math.floor(Date.now() / 1000) });
        break;
      }

      // Persist the resume cursor BEFORE sleeping, so a kill during the pause loses nothing.
      maxMid = oldest;
      await db.groups.updateState(target.accountId, target.groupId, { oldestMid: oldest, lastHistoryAt: Math.floor(Date.now() / 1000) });

      if (control.stopping) break;

      // Human-like pacing: a randomized pause between pages, with an occasional
      // longer "reading break".
      if (pagesSinceRest >= nextRestAt) {
        const rest = randInt(opts.restMinMs, opts.restMaxMs);
        log.info({ restSeconds: Math.round(rest / 1000) }, 'taking a pacing break');
        await sleep(rest);
        pagesSinceRest = 0;
        nextRestAt = randInt(Math.max(3, opts.restEvery - 4), opts.restEvery + 4);
      } else {
        await sleep(randInt(opts.minDelayMs, opts.maxDelayMs));
      }
    }
  } finally {
    log.info({ pageNo, totalSaved, cursorMid: maxMid }, 'history crawl done');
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
