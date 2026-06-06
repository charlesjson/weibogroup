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
import { launchWeiboContext } from './browser.js';
import { loadConfig, type AppConfig, type AccountConfig } from './config.js';
import { ChatDatabase } from './db.js';
import { normalizeMessage } from './normalizer.js';
import { queryGroupMessages, type WeiboMessage } from './weibo-api.js';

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

function minMid(messages: WeiboMessage[]): string | undefined {
  const ids = messages.map((m) => BigInt(String(m.id))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return ids[0]?.toString();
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
  console.log(`[history] page ${pageNo} samples:`);
  for (const idx of picks) {
    const msg = messages[idx];
    console.log(
      `  ${fmtTime(Number(msg.time || 0))} ${msg.from_user?.screen_name || msg.from_uid || 'unknown'}: ` +
        `${clip(String(msg.content || ''))}`,
    );
  }
}

/** Persist one page of messages. Deliberately does NOT fetch fid/image metadata
 *  (that would add requests to the rate-limited upload API); the viewer fetches
 *  images lazily on demand. */
function persistPage(db: ChatDatabase, accountId: string, groupId: string, messages: WeiboMessage[]): number {
  let saved = 0;
  for (const raw of messages) {
    const normalized = normalizeMessage(accountId, groupId, raw);
    if (normalized.user) db.upsertUser(normalized.user);
    if (db.upsertMessage(normalized.message)) saved += 1;
    for (const asset of normalized.assets) db.upsertAsset(asset);
  }
  return saved;
}

interface Target {
  accountId: string;
  profileDir: string;
  groupId: string;
  groupName: string;
}

function resolveTarget(db: ChatDatabase, config: AppConfig, opts: Options): Target {
  // Resolve the account from config (config carries the real profileDir; the DB
  // row may hold a container path). Match by config id or label, else first.
  const accountMatch = (a: AccountConfig): boolean =>
    !opts.account || a.id === opts.account || a.label === opts.account;
  const configAccount = config.accounts.find(accountMatch) ?? config.accounts[0];
  if (!configAccount) throw new Error('No accounts configured. Check your config file.');

  const dbAccount = db.getAccountByConfigId(configAccount.id);
  const accountId = dbAccount ? String(dbAccount.accountId) : configAccount.id;

  // Resolve the group from the DB (id, exact name, or substring), falling back
  // to the account's configured target groups.
  const dbGroups = db.listGroups(accountId);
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

async function gotoWithRetry(page: Page, url: string, attempts = 6): Promise<void> {
  let lastError: unknown;
  for (let i = 0; i < attempts && !control.stopping; i += 1) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      return;
    } catch (error) {
      lastError = error;
      console.warn(`[history] navigation failed (attempt ${i + 1}/${attempts}): ${error instanceof Error ? error.message : error}`);
      await sleep(Math.min(3000 * (i + 1), 20000));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const pageSize = opts.pageSize > 0 ? opts.pageSize : config.queryCount;

  const db = new ChatDatabase(config.databasePath);
  const target = resolveTarget(db, config, opts);

  console.log('═══════════════════════════════════════════════════════');
  console.log(` History crawler`);
  console.log(`   account : ${target.accountId}`);
  console.log(`   group   : ${target.groupName} (${target.groupId})`);
  console.log(`   pacing  : ${opts.minDelayMs / 1000}–${opts.maxDelayMs / 1000}s/page, rest ~${opts.restMinMs / 1000}–${opts.restMaxMs / 1000}s every ~${opts.restEvery} pages`);
  console.log(`   page    : ${pageSize} messages/request`);
  console.log('   stop    : press Ctrl+C (finishes current page, then exits)');
  console.log('═══════════════════════════════════════════════════════');

  // Resume cursor: last persisted oldest mid, else the oldest message we already
  // have, else '0' (newest). '0' means "start from the newest and walk back".
  const state = db.getState(target.accountId, target.groupId);
  let maxMid = state.oldestMid || db.oldestMessageId(target.accountId, target.groupId) || '0';
  console.log(`[history] resuming from oldest_mid=${maxMid}${maxMid === '0' ? ' (fresh — newest first)' : ''}`);

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      if (control.stopping) return;
      control.stopping = true;
      console.log(`\n[history] ${sig} received — finishing current page and shutting down…`);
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
    await gotoWithRetry(page, `${origin}/robots.txt`);

    while (!control.stopping) {
      let messages: WeiboMessage[];
      try {
        const result = await queryGroupMessages(page, target.groupId, maxMid, pageSize);
        messages = result.messages || [];
        if (!Array.isArray(result.messages)) {
          console.error('[history] unexpected query_messages payload:', JSON.stringify(result));
          // No messages array → almost always not logged in / session expired.
          if (pageNo === 0) {
            console.error('[history] API returned no messages array — the session is likely not logged in.');
            console.error('          Log in once with:  npm run collector:headed -- --once --no-history');
            break;
          }
          throw new Error('missing messages array (possible throttle)');
        }
        consecutiveErrors = 0;
      } catch (error) {
        consecutiveErrors += 1;
        const backoff = Math.min(15000 * consecutiveErrors, 90000);
        console.warn(`[history] fetch error (${consecutiveErrors}): ${error instanceof Error ? error.message : error} — backing off ${backoff / 1000}s`);
        if (consecutiveErrors >= 5) {
          console.error('[history] too many consecutive errors — stopping. Re-run later to resume.');
          break;
        }
        await sleep(backoff);
        continue;
      }

      if (!messages.length) {
        // Weibo sometimes signals "no earlier messages" at a cursor that still has
        // records reachable with a smaller, fixed-size request. Try once more with
        // exactly 30 messages before concluding the history is truly exhausted.
        console.log('[history] empty page — attempting one more fetch of 30 messages…');
        await sleep(randInt(opts.minDelayMs, opts.maxDelayMs));
        let retryMessages: WeiboMessage[] = [];
        try {
          const retryResult = await queryGroupMessages(page, target.groupId, maxMid, 30);
          retryMessages = retryResult.messages || [];
        } catch (retryError) {
          console.warn(`[history] retry fetch failed: ${retryError instanceof Error ? retryError.message : retryError}`);
        }
        if (!retryMessages.length) {
          console.log('[history] no more messages — history fully crawled for this group. 🎉');
          break;
        }
        messages = retryMessages;
      }

      const saved = persistPage(db, target.accountId, target.groupId, messages);
      const oldest = minMid(messages);
      const pageTimes = messages.map((m) => Number(m.time || 0)).filter((n) => n > 0);
      const oldestTime = pageTimes.length ? Math.min(...pageTimes) : undefined;
      const newestTime = pageTimes.length ? Math.max(...pageTimes) : undefined;
      totalFetched += messages.length;
      totalSaved += saved;
      pageNo += 1;
      pagesSinceRest += 1;

      console.log(
        `[history] page ${pageNo}: fetched=${messages.length} new=${saved} oldest=${oldest} ` +
          `range=${fmtTime(newestTime)} -> ${fmtTime(oldestTime)} · total new=${totalSaved}`,
      );

      const currentDate = fmtDate(oldestTime);
      const shouldLogSamples = pageNo === 1 || pageNo % 10 === 0 || currentDate !== lastLoggedDate;
      if (shouldLogSamples) {
        const reason = pageNo === 1 ? 'start' : currentDate !== lastLoggedDate ? `date=${currentDate}` : 'interval';
        console.log(`[history] sample log (${reason})`);
        logSampleMessages(pageNo, messages);
      }
      lastLoggedDate = currentDate;

      // Reached the bottom: no older page available.
      if (!oldest || oldest === maxMid) {
        console.log('[history] reached the earliest available message — history fully crawled. 🎉');
        db.updateState(target.accountId, target.groupId, { oldestMid: oldest ?? maxMid, lastHistoryAt: Math.floor(Date.now() / 1000) });
        break;
      }

      // Persist the resume cursor BEFORE sleeping, so a kill during the pause loses nothing.
      maxMid = oldest;
      db.updateState(target.accountId, target.groupId, { oldestMid: oldest, lastHistoryAt: Math.floor(Date.now() / 1000) });

      if (control.stopping) break;

      // Human-like pacing: a randomized pause between pages, with an occasional
      // longer "reading break".
      if (pagesSinceRest >= nextRestAt) {
        const rest = randInt(opts.restMinMs, opts.restMaxMs);
        console.log(`[history] taking a break (~${Math.round(rest / 1000)}s)…`);
        await sleep(rest);
        pagesSinceRest = 0;
        nextRestAt = randInt(Math.max(3, opts.restEvery - 4), opts.restEvery + 4);
      } else {
        await sleep(randInt(opts.minDelayMs, opts.maxDelayMs));
      }
    }
  } finally {
    console.log(`[history] done — crawled ${pageNo} page(s), ${totalSaved} new message(s) saved. Cursor at oldest_mid=${maxMid}.`);
    await context?.close().catch(() => undefined);
    db.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
