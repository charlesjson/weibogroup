import type { BrowserContext, Page } from 'playwright';
import { launchWeiboContext } from '../weibo/browser.js';
import { loadConfig, type AccountConfig, type AppConfig, type TargetGroupConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { createEventPublisher, type EventPublisher } from '../event-bus.js';
import { childLogger, rootLogger, type Logger } from '../logger.js';
import { runRealtimeListener } from '../weibo/realtime.js';
import { queryContacts, queryFileMeta, queryGroupMessages, queryPrimaryInfo, type WeiboMessage } from '../weibo/api.js';
import { runGroupProfileSync } from './profile-scraper.js';
import { gotoWithRetry, sleep, sleepInterruptibly } from '../utils/navigation.js';
import { compareMessageId } from '../utils/message-id.js';
import { isRecord } from '../utils/helpers.js';
import { persistBatch, type PersistBatchResult } from '../weibo/persist.js';
import { syncConfiguredGroupTracking } from './group-tracking.js';
// Alert events are written to the DB outbox for matcher to consume.

const collectorLog: Logger = rootLogger.child({ module: 'collector' });

interface RuntimeAccount {
  id: string;
  configId: string;
  label: string;
  profileDir: string;
  enabled: boolean;
  configuredGroups: TargetGroupConfig[];
}

interface ResolvedGroup {
  accountId: string;
  name: string;
  id: string;
}

function randomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function collectWeiboPostUrls(page: Page): Promise<string[]> {
  const postHrefPatterns = [
    /\/detail\/[A-Za-z0-9]+(?:[/?#]|$)/,
    /\/status\/[A-Za-z0-9]+(?:[/?#]|$)/,
    /\/\d+\/[A-Za-z0-9]+(?:[/?#]|$)/,
  ];

  const patternSources = JSON.stringify(postHrefPatterns.map((r) => r.source));
  return page.evaluate(`
    (() => {
      var __name = function(fn){ return fn; };
      const patterns = ${patternSources};
      const postHrefPatterns = patterns.map(function(s){ return new RegExp(s); });
      const isVisible = function(element){
        if (!(element instanceof HTMLElement)) return false;
        var style = window.getComputedStyle(element);
        if (style.visibility === 'hidden' || style.display === 'none') return false;
        var rect = element.getBoundingClientRect();
        return rect.width >= 24 && rect.height >= 18;
      };
      const normalizeHref = function(href){
        try {
          var url = new URL(href, window.location.href);
          if (url.hostname !== 'weibo.com' && !url.hostname.endsWith('.weibo.com')) return;
          if (!postHrefPatterns.some(function(p){ return p.test(url.pathname); })) return;
          url.hash = '';
          return url.toString();
        } catch (e) {}
      };
      const candidates = new Set();
      var anchors = document.querySelectorAll('a[href]');
      for (var i = 0; i < anchors.length; i++) {
        var anchor = anchors[i];
        if (!isVisible(anchor)) continue;
        var text = (anchor.textContent || '').replace(/\\s+/g, ' ').trim();
        if (text.includes('关注')) continue;
        var followContainer = anchor.closest('[role="button"], button, aside, header, nav');
        if (followContainer && (followContainer.textContent || '').includes('关注')) continue;
        var normalized = normalizeHref(anchor.getAttribute('href') || '');
        if (!normalized) continue;
        candidates.add(normalized);
      }
      return Array.from(candidates);
    })()
  `);
}

async function browseRandomWeiboPosts(page: Page, log: Logger): Promise<number> {
  const postUrls = shuffle(await collectWeiboPostUrls(page));
  if (postUrls.length === 0) return 0;

  const visitCount = Math.min(postUrls.length, randomInt(2, 4));
  let visited = 0;

  for (const postUrl of postUrls.slice(0, visitCount)) {
    try {
      await page.goto(postUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
      visited += 1;
      await page.waitForTimeout(randomInt(2000, 5000));
    } catch (error) {
      log.warn({ err: error instanceof Error ? error.message : String(error), postUrl }, 'random weibo post browse failed');
    }
  }

  return visited;
}

async function refreshLoginSession(page: Page, config: AppConfig): Promise<void> {
  collectorLog.info('chat UI visible but API auth failed — refreshing Weibo session');
  await page.goto('https://weibo.com', { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForTimeout(randomInt(4000, 8000));
  await gotoWithRetry(page, config.chatUrl, 3, 'collector-login-refresh');
  await page.waitForTimeout(randomInt(3000, 6000));
}

async function tryRefreshLoginSession(page: Page, config: AppConfig): Promise<void> {
  try {
    await refreshLoginSession(page, config);
  } catch (err) {
    collectorLog.warn({ err: err instanceof Error ? err.message : String(err) }, 'Weibo session refresh during login failed');
    await gotoWithRetry(page, config.chatUrl, 2, 'collector-login-refresh-recover').catch((recoverErr) => {
      collectorLog.warn({ err: recoverErr instanceof Error ? recoverErr.message : String(recoverErr) }, 'Weibo chat recovery after login refresh failed');
    });
  }
}

function summarizePrimaryInfo(primary: unknown): Record<string, unknown> {
  if (!isRecord(primary)) return { shape: typeof primary };
  const profile = isRecord(primary.profile) ? primary.profile : undefined;
  return {
    keys: Object.keys(primary).slice(0, 12),
    hasProfile: Boolean(profile),
    profileIdPresent: profile?.id != null,
    result: primary.result,
    errorCode: primary.error_code ?? primary.errno ?? primary.code,
    error: primary.error ?? primary.errmsg ?? primary.message,
  };
}

async function waitForLogin(page: Page, config: AppConfig): Promise<void> {
  await gotoWithRetry(page, config.chatUrl, 6, 'collector');

  // Headless: SPA may take a few seconds to render after navigation, so we retry
  // a handful of times before giving up.  Headed: wait up to ~9 min for the user
  // to log in manually (scan QR code, enter phone number, etc.).
  const maxRetries = config.headless ? 16 : 180;
  let silentRefreshAttempted = false;

  for (let i = 0; i < maxRetries; i += 1) {
    const bodyText = await page.locator('body').innerText({ timeout: 3000 }).catch(() => '');
    const looksLoggedIn = /聊天|消息|联系人|群/.test(bodyText) && !/扫码登录|账号登录|请输入手机号|验证码/.test(bodyText);
    if (looksLoggedIn) {
      // Verify session is genuinely valid by making an API call.
      // Page body text can show the chat UI from cache / service-worker even
      // with expired cookies, so we cross-check with a lightweight API request.
      try {
        const primary = await queryPrimaryInfo(page);
        if (primary?.profile?.id != null) return;
        collectorLog.info({ primary: summarizePrimaryInfo(primary) }, 'chat UI visible but API auth failed');
        if (config.headless && !silentRefreshAttempted) {
          silentRefreshAttempted = true;
          await tryRefreshLoginSession(page, config);
          continue;
        }
      } catch (err) {
        collectorLog.info({ err: err instanceof Error ? err.message : String(err) }, 'chat UI visible but API call failed');
        if (config.headless && !silentRefreshAttempted) {
          silentRefreshAttempted = true;
          await tryRefreshLoginSession(page, config);
          continue;
        }
      }
    }
    if (config.headless && i === maxRetries - 1) {
      throw new Error('Not logged in and headless=true. Run with --headed once and login in the browser window.');
    }
    collectorLog.info('waiting for Weibo login in the browser window');
    await page.waitForTimeout(3000);
  }

  throw new Error('Timed out waiting for Weibo login.');
}

function accountConfigsById(config: AppConfig): Map<string, AccountConfig> {
  return new Map(config.accounts.map((account) => [account.id, account]));
}

async function seedConfigAccounts(db: ChatDatabase, config: AppConfig): Promise<void> {
  for (const account of config.accounts) {
    const existing = await db.accounts.getAccountByConfigId(account.id);
    const effectiveId = existing ? String(existing.accountId) : account.id;
    await db.accounts.upsertAccount({
      accountId: effectiveId,
      configId: account.id,
      label: account.label || account.id,
      profileDir: account.profileDir,
      enabled: account.enabled !== false,
    });

    for (const group of account.targetGroups || []) {
      if (!group.id) continue;
      await syncConfiguredGroupTracking(db, effectiveId, {
        id: group.id,
        name: group.name,
        tracked: group.tracked,
      });
    }
  }
}

async function loadRuntimeAccounts(db: ChatDatabase, config: AppConfig): Promise<RuntimeAccount[]> {
  await seedConfigAccounts(db, config);
  const configs = accountConfigsById(config);

  const accounts = (await db.accounts.listAccounts())
    .filter((row) => Number(row.enabled) !== 0)
    .map((row) => {
      const id = String(row.accountId);
      const configId = String(row.configId || row.accountId);
      const configured = configs.get(configId);
      return {
        id,
        configId,
        label: String(row.screenName || row.label || id),
        profileDir: String(row.profileDir || configured?.profileDir || `.weibo-profile-${id}`),
        enabled: true,
        configuredGroups: configured?.targetGroups || [],
      };
    });
  rootLogger.info({ count: accounts.length }, 'accounts loaded');
  return accounts;
}

async function syncAccountProfile(db: ChatDatabase, page: Page, account: RuntimeAccount, log: Logger): Promise<string | undefined> {
  log.info('syncing account profile');
  const primary = await queryPrimaryInfo(page);
  const profile = primary.profile;
  const uid = profile?.id == null ? undefined : String(profile.id);

  await db.accounts.upsertAccount({
    accountId: account.id,
    configId: account.configId,
    label: account.label,
    profileDir: account.profileDir,
    uid,
    screenName: profile?.screen_name || profile?.name,
    avatarUrl: profile?.profileImageUrl,
    enabled: account.enabled,
    rawJson: primary,
  });

  log.info({ uid, screenName: profile?.screen_name }, 'account profile synced');
  return uid;
}

type CookieEntry = { name?: string; value?: string; domain?: string; expires?: number };

async function syncAccountCookies(db: ChatDatabase, context: BrowserContext, accountId: string, log?: Logger): Promise<void> {
  const cookies = await context.cookies([
    'https://weibo.com',
    'https://api.weibo.com',
    'https://upload.api.weibo.com',
    'https://web.im.weibo.com',
  ]);

  const currentJson = JSON.stringify(cookies);

  // Compare with stored cookies — skip DB write if nothing changed.
  const account = await db.accounts.getAccount(accountId);
  const storedJson = typeof account?.cookiesJson === 'string' ? account.cookiesJson : '';

  if (currentJson === storedJson) return;

  await db.accounts.updateAccountCookies(accountId, cookies);

  // Build a human-readable diff so we can see what the main-site refresh actually did.
  const storedList: CookieEntry[] = storedJson ? JSON.parse(storedJson) : [];
  const currentList: CookieEntry[] = cookies as CookieEntry[];

  const key = (c: CookieEntry) => `${c.name ?? '?'}@${c.domain ?? '?'}`;
  const storedMap = new Map(storedList.map((c) => [key(c), c]));
  const currentMap = new Map(currentList.map((c) => [key(c), c]));

  const added = currentList.filter((c) => !storedMap.has(key(c))).map((c) => c.name);
  const removed = storedList.filter((c) => !currentMap.has(key(c))).map((c) => c.name);
  const changed = currentList
    .filter((c) => {
      const prev = storedMap.get(key(c));
      return prev && String(prev.value ?? '') !== String(c.value ?? '');
    })
    .map((c) => c.name);

  (log ?? collectorLog).info({ count: cookies.length, added, removed, changed }, '🍪 cookies updated');
}

async function syncContactGroups(db: ChatDatabase, page: Page, account: RuntimeAccount, log: Logger): Promise<void> {
  log.info('syncing contact groups');
  const contacts = await queryContacts(page, 200);
  if (!isRecord(contacts) || !Array.isArray(contacts.contacts)) {
    log.warn('contacts response missing or malformed');
    return;
  }

  let groupCount = 0;
  for (const contact of contacts.contacts) {
    if (!isRecord(contact) || !isRecord(contact.user)) continue;
    const user = contact.user;
    const id = user.idstr ?? user.id;
    const name = user.name ?? user.screen_name;
    const isGroupConversation = Number(user.type) === 2;
    if (id == null || name == null || !isGroupConversation) continue;
    await db.groups.upsertGroup(account.id, String(id), String(name), user, false);
    groupCount += 1;
  }

  for (const group of account.configuredGroups) {
    if (!group.id) continue;
    await syncConfiguredGroupTracking(db, account.id, {
      id: group.id,
      name: group.name,
      tracked: group.tracked,
    });
  }

  const pruned = await db.messages.pruneNonGroupConversations(account.id);
  log.info({ groupCount, pruned }, 'contact groups synced');
}

async function resolveConfiguredGroup(page: Page, account: RuntimeAccount, group: TargetGroupConfig): Promise<ResolvedGroup> {
  if (group.id) return { accountId: account.id, name: group.name, id: group.id };

  const contacts = await queryContacts(page, 200);
  if (!isRecord(contacts) || !Array.isArray(contacts.contacts)) throw new Error('Could not read contacts response while resolving group id.');

  for (const contact of contacts.contacts) {
    if (!isRecord(contact) || !isRecord(contact.user)) continue;
    const user = contact.user;
    const name = String(user.name ?? user.screen_name ?? '');
    const id = String(user.idstr ?? user.id ?? '');
    if (name === group.name && id) return { accountId: account.id, name, id };
  }

  throw new Error(`Could not resolve group id for "${group.name}" in account "${account.id}".`);
}

async function trackedGroups(db: ChatDatabase, page: Page, account: RuntimeAccount, log: Logger): Promise<ResolvedGroup[]> {
  for (const group of account.configuredGroups) {
    const resolved = await resolveConfiguredGroup(page, account, group);
    log.info({ groupId: resolved.id, name: resolved.name }, 'configured group resolved');
    await syncConfiguredGroupTracking(db, account.id, {
      id: resolved.id,
      name: resolved.name,
      tracked: group.tracked,
    });
  }

  const groups = (await db.groups.trackedGroups(account.id)).map((group) => ({
    accountId: account.id,
    id: group.groupId,
    name: group.name,
  }));
  log.info({ count: groups.length, groups: groups.map((g) => g.name) }, 'tracked groups resolved');
  return groups;
}

/**
 * Per-page bounded queue for fid metadata fetches.
 *
 * `queryFileMeta(page, fid)` calls `page.evaluate`, which Playwright serialises
 * per-page. Without a concurrency cap, fire-and-forget background tasks from
 * successive batches pile up competing page.evaluate calls that contend with
 * the main queryGroupMessages fetches on the same page.
 *
 * This semaphore caps concurrent in-flight `queryFileMeta` calls to a small
 * number (2) so the page stays responsive for polling + history crawling.
 */
function createFidWorkQueue(
  db: ChatDatabase,
  page: Page,
  log: Logger,
): {
  enqueue(accountId: string, groupId: string, fid: string, messageIds: Set<string>): void;
  drain(): Promise<void>;
} {
  const MAX_CONCURRENT = 2;
  let active = 0;
  const pending: Array<() => Promise<void>> = [];

  async function runOne(
    db: ChatDatabase,
    accountId: string,
    groupId: string,
    fid: string,
    messageIds: Set<string>,
  ): Promise<void> {
    try {
      const meta = await queryFileMeta(page, fid);
      const metaRecord = isRecord(meta) ? meta : {};
      // Prefer msget (original file) over msget_thumbnail — the thumbnail
      // endpoint caps at 600px regardless of imageType=origin.
      const thumbUrl = `https://upload.api.weibo.com/2/mss/msget?fid=${encodeURIComponent(fid)}&source=209678993`;
      for (const messageId of messageIds) {
        await db.messages.upsertAsset({
          accountId,
          groupId,
          messageId,
          assetType: 'fid',
          assetKey: fid,
          url: thumbUrl,
          title: String(metaRecord.filename ?? fid),
          rawJson: meta,
        });
      }
    } catch (error) {
      log.warn({ fid, err: error instanceof Error ? error.message : String(error) }, 'failed to fetch fid meta');
    }
  }

  function next(): void {
    if (!pending.length) return;
    const task = pending.shift()!;
    active += 1;
    task().finally(() => {
      active -= 1;
      next();
    });
  }

  return {
    enqueue(accountId: string, groupId: string, fid: string, messageIds: Set<string>): void {
      pending.push(() => runOne(db, accountId, groupId, fid, messageIds));
      if (active < MAX_CONCURRENT) next();
    },
    async drain(): Promise<void> {
      // Wait until all pending + active work is done, ignoring errors.
      while (pending.length > 0 || active > 0) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
  };
}

/**
 * Persist a batch of messages to the DB. Fid metadata is enqueued to the
 * bounded background queue instead of blocking the caller.
 */
async function persistMessages(
  db: ChatDatabase,
  group: ResolvedGroup,
  messages: WeiboMessage[],
  fidQueue: ReturnType<typeof createFidWorkQueue> | undefined,
): Promise<PersistBatchResult> {
  const result = await persistBatch(db, group.accountId, group.id, messages);

  if (fidQueue && result.fidOwners.size > 0) {
    for (const [fid, messageIds] of result.fidOwners) {
      fidQueue.enqueue(group.accountId, group.id, fid, messageIds);
    }
  }

  await db.groups.updateState(group.accountId, group.id, {
    lastPollAt: Math.floor(Date.now() / 1000),
  });

  // Write alert events into the DB outbox. matcher will consume them and
  // backfill any missed rows if the process crashes mid-batch.
  if (result.saved > 0) {
    const alertMessages = messages
      .filter((msg) => result.savedMessageIds.has(String(msg.mid ?? msg.id ?? '')))
      .map((msg) => {
        const fromUser = msg.from_user as Record<string, unknown> | undefined;
        return {
          messageId: String(msg.mid ?? msg.id ?? ''),
          content: String(msg.content || ''),
          accountId: group.accountId,
          groupId: group.id,
          groupName: group.name,
          senderUid: String(msg.from_uid ?? fromUser?.idstr ?? fromUser?.id ?? ''),
          senderName: String(fromUser?.screen_name ?? fromUser?.name ?? msg.from_uid ?? ''),
          messageTime: typeof msg.time === 'number' ? msg.time : undefined,
        };
      });
    if (alertMessages.length > 0) {
      await Promise.all(alertMessages.map((msg) => (
        db.alerts.insertAlertEvent({
          accountId: group.accountId,
          groupId: group.id,
          messageId: msg.messageId,
          source: 'weibo-collector',
          payloadJson: JSON.stringify({
            content: msg.content,
            senderUid: msg.senderUid,
            senderName: msg.senderName,
            messageTime: msg.messageTime,
            groupName: group.name,
          }),
        })
      )));
      collectorLog.info({ groupId: group.id, inserted: alertMessages.length }, 'collector queued alert_events');
    }
  }

  return result;
}

async function crawlHistory(db: ChatDatabase, page: Page, config: AppConfig, group: ResolvedGroup, fidQueue: ReturnType<typeof createFidWorkQueue>, log: Logger): Promise<void> {
  // Always start from the actual oldest message in the DB (not a cached value), so
  // every restart continues exactly where the previous history crawl left off.
  let max = await db.messages.oldestMessageId(group.accountId, group.id) || '0';

  for (let pageNo = 0; pageNo < config.historyScrollPages; pageNo += 1) {
    const apiResult = await queryGroupMessages(page, group.id, max, config.queryCount);
    const messages = apiResult.messages || [];
    if (!messages.length) break;

    const p = await persistMessages(db, group, messages, fidQueue);
    log.info({ page: pageNo + 1, fetched: messages.length, saved: p.saved, oldest: p.oldestMid }, 'history page');

    if (!p.oldestMid || p.oldestMid === max) break;
    max = p.oldestMid;
    await db.groups.updateState(group.accountId, group.id, { oldestMid: p.oldestMid, lastHistoryAt: Math.floor(Date.now() / 1000) });
    await page.waitForTimeout(1000);
  }
}

async function publishLatestUpdate(publisher: EventPublisher, group: ResolvedGroup, p: PersistBatchResult, source: string): Promise<void> {
  if (!p.newestMid) return;

  await publisher.publishGroupUpdated({
    type: 'group-updated',
    accountId: group.accountId,
    groupId: group.id,
    newestMessageId: p.newestMid,
    lastMessageTime: p.lastMessageTime,
    source,
  });
}

async function pollLatest(db: ChatDatabase, page: Page, config: AppConfig, publisher: EventPublisher, group: ResolvedGroup, source: string, fidQueue: ReturnType<typeof createFidWorkQueue>, log: Logger): Promise<void> {
  const result = await queryGroupMessages(page, group.id, '0', config.queryCount);
  const messages = result.messages || [];
  const p = await persistMessages(db, group, messages, fidQueue);
  log.info({
    source,
    fetched: messages.length,
    saved: p.saved,
    inserted: p.savedMessageIds.size,
    newest: p.newestMid ?? null,
  }, 'latest poll');
  if (p.saved > 0) await publishLatestUpdate(publisher, group, p, source);
}

async function initSessionAndQueueGapFills(db: ChatDatabase, page: Page, config: AppConfig, publisher: EventPublisher, group: ResolvedGroup, fidQueue: ReturnType<typeof createFidWorkQueue>, log: Logger): Promise<void> {
  const result = await queryGroupMessages(page, group.id, '0', config.queryCount);
  const messages = result.messages || [];
  if (!messages.length) return;

  // Save first page. newestMid gets MAX semantics → A_new is pinned immediately.
  const p = await persistMessages(db, group, messages, fidQueue);
  if (p.saved > 0) await publishLatestUpdate(publisher, group, p, 'startup');

  if (!p.newestMid || !p.oldestMid) return;

  // Record this startup as a new session row: A = newest now, B = oldest in first page.
  // B will decrease toward A of the previous session as the catch-up job runs.
  const session = await db.groups.createSession(group.accountId, group.id, p.newestMid, p.oldestMid);
  log.info({ sessionId: session.id, newest: p.newestMid, oldest: p.oldestMid }, 'session created');

  // Detect gaps between every pair of adjacent sessions and queue fill jobs.
  const gaps = await db.groups.findGaps(group.accountId, group.id);
  for (const gap of gaps) {
    const existing = await db.groups.getActiveCatchupJobForSession(gap.sessionId);
    if (existing) {
      log.info({ sessionId: gap.sessionId, jobId: existing.id }, 'catch-up already active');
      continue;
    }
    const job = await db.groups.enqueueCatchupJob({
      accountId: group.accountId,
      groupId: group.id,
      cursorMid: gap.cursorMid,
      targetMid: gap.targetMid,
      sessionId: gap.sessionId,
      requestCount: config.queryCount,
    });
    log.info({ sessionId: gap.sessionId, target: gap.targetMid, cursor: gap.cursorMid, jobId: job.id }, 'catch-up job queued');
  }
}

async function publishHistoryJobUpdate(
  publisher: EventPublisher,
  job: {
    id: number;
    accountId: string;
    groupId: string;
    status: 'queued' | 'running' | 'succeeded' | 'failed';
    fetchedCount: number;
    savedCount: number;
    exhausted: boolean;
    cursorMid?: string;
    error?: string;
  },
): Promise<void> {
  await publisher.publishHistoryJobUpdated({
    type: 'history-job-updated',
    id: job.id,
    accountId: job.accountId,
    groupId: job.groupId,
    status: job.status,
    fetchedCount: job.fetchedCount,
    savedCount: job.savedCount,
    exhausted: job.exhausted,
    cursorMid: job.cursorMid,
    error: job.error,
  });
}

async function processHistoryJobs(
  db: ChatDatabase,
  page: Page,
  config: AppConfig,
  publisher: EventPublisher,
  account: RuntimeAccount,
  fidQueue: ReturnType<typeof createFidWorkQueue>,
  shouldStop: () => boolean,
  log: Logger,
): Promise<void> {
  for (;;) {
    if (shouldStop()) return;
    const job = await db.groups.claimNextHistoryJob(account.id);
    if (!job) return;

    const groupRow = (await db.groups.listGroups(account.id)).find((row) => String(row.groupId) === job.groupId);
    const group: ResolvedGroup = {
      accountId: account.id,
      id: job.groupId,
      name: String(groupRow?.name ?? job.groupId),
    };
    const state = await db.groups.getState(account.id, group.id);
    let cursor = job.cursorMid || state.oldestMid || await db.messages.oldestMessageId(account.id, group.id) || '0';
    let fetchedCount = 0;
    let savedCount = 0;
    let exhausted = false;
    let lastLastMessageTime: number | undefined;

    const jobLog = log.child({ jobId: job.id, jobKind: job.jobKind });
    try {
      jobLog.info({ cursor }, 'history job started');
      await publishHistoryJobUpdate(publisher, {
        id: job.id,
        accountId: account.id,
        groupId: group.id,
        status: 'running',
        fetchedCount: 0,
        savedCount: 0,
        exhausted: false,
        cursorMid: cursor,
      });

      // catchup jobs run until targetMid is reached, ignoring requestedPages.
      const maxPages = job.jobKind === 'catchup' ? Number.MAX_SAFE_INTEGER : job.requestedPages;
      for (let pageNo = 0; pageNo < maxPages; pageNo += 1) {
        if (shouldStop()) break;
        let result = await queryGroupMessages(page, group.id, cursor, job.requestCount);
        let messages = result.messages || [];
        if (!messages.length && job.requestCount !== 30) {
          result = await queryGroupMessages(page, group.id, cursor, 30);
          messages = result.messages || [];
        }
        if (!messages.length) {
          exhausted = true;
          break;
        }

        fetchedCount += messages.length;
        const p = await persistMessages(db, group, messages, fidQueue);
        savedCount += p.saved;
        lastLastMessageTime = p.lastMessageTime;
        jobLog.info({ page: pageNo + 1, fetched: messages.length, saved: p.saved, oldest: p.oldestMid }, 'history job page');

        if (!p.oldestMid || p.oldestMid === cursor) {
          exhausted = true;
          cursor = p.oldestMid || cursor;
          break;
        }

        // For catch-up jobs: stop when we reach (or pass) the target session's newest mid.
        if (job.jobKind === 'catchup' && job.targetMid && compareMessageId(p.oldestMid, job.targetMid) <= 0) {
          exhausted = true;
          cursor = job.targetMid;
          break;
        }

        cursor = p.oldestMid;

        if (job.jobKind === 'catchup') {
          // Track cursor in the job row itself (crash-safe) and update session_oldest.
          await db.groups.updateHistoryJobCursor(job.id, cursor);
          if (job.sessionId != null) await db.groups.updateSessionOldest(job.sessionId, cursor);
        } else {
          await db.groups.updateState(group.accountId, group.id, {
            oldestMid: cursor,
            lastHistoryAt: Math.floor(Date.now() / 1000),
          });
        }

        if (pageNo + 1 < job.requestedPages) await page.waitForTimeout(1200);
      }

      const completed = await db.groups.completeHistoryJob(job.id, {
        fetchedCount,
        savedCount,
        exhausted,
        cursorMid: cursor,
      });

      // For catch-up jobs: seal gap_filled_at so findGaps() stops treating this pair as a gap.
      if (job.jobKind === 'catchup' && exhausted && job.sessionId != null) {
        await db.groups.sealGap(job.sessionId);
        jobLog.info({ sessionId: job.sessionId, target: job.targetMid, cursor: job.cursorMid, fetchedCount, savedCount }, 'gap sealed');
      }

      if (savedCount > 0) {
        await publisher.publishGroupUpdated({
          type: 'group-updated',
          accountId: group.accountId,
          groupId: group.id,
          newestMessageId: await db.messages.newestMessageId(group.accountId, group.id),
          lastMessageTime: lastLastMessageTime,
          source: job.jobKind === 'catchup' ? 'catchup-job' : 'history-job',
        });
      }
      if (completed) {
        await publishHistoryJobUpdate(publisher, completed);
        jobLog.info({ fetched: completed.fetchedCount, saved: completed.savedCount, exhausted: completed.exhausted }, 'history job finished');
      }
      await page.waitForTimeout(800);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const cause = (error instanceof Error ? (error as { cause?: unknown }).cause : undefined);
      const causeMsg = cause instanceof Error ? cause.message : (cause != null ? String(cause) : undefined);
      jobLog.warn({ err: message, cause: causeMsg }, 'history job failed');
      const failed = await db.groups.failHistoryJob(job.id, causeMsg ? `${message} | cause: ${causeMsg}` : message);
      if (failed) await publishHistoryJobUpdate(publisher, failed);
      await page.waitForTimeout(3000);
    }
  }
}

function createLatestScheduler(db: ChatDatabase, page: Page, config: AppConfig, publisher: EventPublisher, fidQueue: ReturnType<typeof createFidWorkQueue>, account: RuntimeAccount, log: Logger) {
  const byId = new Map<string, ResolvedGroup>();
  const running = new Set<string>();
  const pending = new Set<string>();

  async function refreshGroups(): Promise<void> {
    const groups = await trackedGroups(db, page, account, log);
    byId.clear();
    for (const group of groups) byId.set(group.id, group);
  }

  async function run(group: ResolvedGroup, reason: string): Promise<void> {
    if (running.has(group.id)) {
      pending.add(group.id);
      return;
    }

    running.add(group.id);
    const gLog = log.child({ group: group.name });
    try {
      gLog.info({ reason }, 'latest refresh triggered');
      await pollLatest(db, page, config, publisher, group, reason, fidQueue, gLog);
    } finally {
      running.delete(group.id);
      if (pending.delete(group.id)) await run(group, 'queued-update');
    }
  }

  return {
    async refreshGroups(): Promise<void> {
      await refreshGroups();
    },
    has(groupId: string): boolean {
      return byId.has(groupId);
    },
    async trigger(groupId: string, reason: string): Promise<void> {
      const group = byId.get(groupId);
      if (group) await run(group, reason);
    },
    async triggerAll(reason: string): Promise<void> {
      await refreshGroups();
      for (const group of byId.values()) await run(group, reason);
    },
    groups(): ResolvedGroup[] {
      return [...byId.values()];
    },
  };
}

async function runRealtimeWorker(
  page: Page,
  config: AppConfig,
  userId: string,
  scheduler: ReturnType<typeof createLatestScheduler>,
  shouldStop: () => boolean,
  log: Logger,
): Promise<void> {
  let startupFailures = 0;

  while (!shouldStop()) {
    try {
      await gotoWithRetry(page, config.chatUrl, 6, 'collector-realtime-init', shouldStop);
      startupFailures = 0;
      await runRealtimeListener(page, {
        userId,
        isTrackedGroup: (groupId: string) => scheduler.has(groupId),
        connectTimeoutMs: config.realtimeConnectTimeoutMs,
        shouldStop,
        recoverPage: async () => {
          await gotoWithRetry(page, config.chatUrl, 6, 'collector-realtime-recover', shouldStop);
        },
        log,
        onGroupEvent: async (event) => {
          log.info({ groupId: event.groupId, version: event.currentVersion }, 'realtime group event');
          await scheduler.trigger(event.groupId, event.currentVersion ? `realtime:${event.currentVersion}` : 'realtime');
        },
      });
      if (shouldStop() || page.isClosed()) return;
      log.warn('realtime listener exited unexpectedly, restarting');
    } catch (error) {
      if (shouldStop() || page.isClosed()) return;
      startupFailures += 1;
      const backoffMs = Math.min(5000 * Math.pow(2, Math.min(startupFailures - 1, 4)), 60_000);
      log.warn(
        { err: error instanceof Error ? error.message : String(error), startupFailures, backoffMs },
        'realtime worker failed, retrying in background',
      );
      if (!(await sleepInterruptibly(backoffMs, shouldStop))) return;
    }
  }
}

async function runAccountWorker(
  db: ChatDatabase,
  config: AppConfig,
  publisher: EventPublisher,
  account: RuntimeAccount,
  shouldStop: () => boolean,
): Promise<void> {
  const log = childLogger({ account: account.label || account.id });
  let context: BrowserContext | undefined;
  let realtimePage: Page | undefined;
  let realtimeDone: Promise<void> | undefined;
  let stopRealtime = false;
  let fidQueue: ReturnType<typeof createFidWorkQueue> | undefined;

  try {
    context = await launchWeiboContext(config, account.profileDir, log);
    const page = context.pages()[0] || await context.newPage();
    log.info('waiting for login');
    await waitForLogin(page, config);
    log.info('login confirmed');
    await syncAccountCookies(db, context, account.id, log);
    const userId = await syncAccountProfile(db, page, account, log);
    if (userId && userId !== account.id) {
      log.info({ oldId: account.id, newId: userId }, 'account id updated from profile');
      await db.accounts.renameAccount(account.id, userId);
      account.id = userId;
    }
    await syncContactGroups(db, page, account, log);
    await publisher.publishAccountStatus({ type: 'account-status', accountId: account.id, online: true });
    log.info('session online');

    // Bounded fid-metadata queue — shared across all groups under this account so
    // every batch enqueues work into the same semaphore-guarded consumer.
    fidQueue = createFidWorkQueue(db, page, log);

    const scheduler = createLatestScheduler(db, page, config, publisher, fidQueue, account, log);
    await scheduler.refreshGroups();
    const groups = scheduler.groups();
    log.info({ count: groups.length }, 'tracking groups');

    await db.groups.resetRunningJobs(account.id);
    // initSession first: creates session row and queues gap-fill jobs before crawlHistory
    // modifies session_oldest, so findGaps() sees the correct cursor (oldest1) at queue time.
    for (const group of groups) {
      const gLog = log.child({ group: group.name });
      await initSessionAndQueueGapFills(db, page, config, publisher, group, fidQueue, gLog);
    }
    for (const group of groups) {
      const gLog = log.child({ group: group.name });
      await crawlHistory(db, page, config, group, fidQueue, gLog);
    }

    // Initial member profile sync (runs once at startup, non-blocking for polling loop)
    for (const group of groups) {
      await runGroupProfileSync(db, page, account.id, { id: group.id, name: group.name }).catch(
        (err) => log.warn({ group: group.name, err: err instanceof Error ? err.message : String(err) }, 'profile sync failed'),
      );
    }

    if (config.realtimeEnabled && userId) {
      log.info('starting realtime listener in background');
      realtimePage = await context.newPage();
      const activeRealtimePage = realtimePage;
      realtimeDone = runRealtimeWorker(activeRealtimePage, config, userId, scheduler, () => stopRealtime || shouldStop(), log);
    }

    const PROFILE_SYNC_INTERVAL_MS = 60 * 60 * 1000;
    const HEARTBEAT_INTERVAL_MS = 30_000;
    const SESSION_REFRESH_INTERVAL_MS = 20 * 60 * 1000;
    let nextPollAt = Date.now() + config.pollIntervalMs;
    let nextProfileSyncAt = Date.now() + PROFILE_SYNC_INTERVAL_MS;
    let nextHeartbeatAt = Date.now() + HEARTBEAT_INTERVAL_MS;
    let nextSessionRefreshAt = 0; // run once immediately after startup

    while (!shouldStop()) {
      await processHistoryJobs(db, page, config, publisher, account, fidQueue, shouldStop, log).catch((error) => {
        const msg = error instanceof Error ? error.message : String(error);
        const cause = (error instanceof Error ? (error as { cause?: unknown }).cause : undefined);
        const causeMsg = cause instanceof Error ? cause.message : (cause != null ? String(cause) : undefined);
        log.warn({ err: msg, cause: causeMsg }, 'history job loop error');
      });
      if (shouldStop()) break;

      const now = Date.now();
      if (now >= nextPollAt) {
        nextPollAt = now + config.pollIntervalMs;
        log.info('fallback poll triggered');
        await syncAccountCookies(db, context, account.id).catch(() => undefined);
        await syncContactGroups(db, page, account, log).catch(() => undefined);
        await scheduler.triggerAll('fallback-timer');
      }

      if (now >= nextHeartbeatAt) {
        nextHeartbeatAt = now + HEARTBEAT_INTERVAL_MS;
        await publisher.publishAccountStatus({ type: 'account-status', accountId: account.id, online: true }).catch(() => undefined);
      }

      if (now >= nextSessionRefreshAt) {
        nextSessionRefreshAt = now + SESSION_REFRESH_INTERVAL_MS;
        let refreshPage: Page | undefined;
        try {
          // Visit weibo.com so its JavaScript can refresh session cookies.
          // The chat SPA alone does not trigger the SSO keepalive that the
          // main site's passport / visitor pings provide.
          refreshPage = await context.newPage();
          await refreshPage.goto('https://weibo.com', { waitUntil: 'domcontentloaded', timeout: 15000 });
          await refreshPage.waitForTimeout(randomInt(4000, 8000));
          const browsedPosts = await browseRandomWeiboPosts(refreshPage, log).catch((err) => {
            log.warn({ err: err instanceof Error ? err.message : String(err) }, 'random weibo browsing failed');
            return 0;
          });
          await refreshPage.goto('https://weibo.com', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => undefined);
          await refreshPage.waitForTimeout(randomInt(6000, 10000)); // let JS pings run after browsing
          await syncAccountCookies(db, context, account.id).catch(() => undefined);
          log.info({ intervalMs: SESSION_REFRESH_INTERVAL_MS, browsedPosts }, 'session refreshed via weibo.com');
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'session refresh failed');
        } finally {
          await refreshPage?.close().catch(() => undefined);
        }
      }

      if (now >= nextProfileSyncAt) {
        nextProfileSyncAt = now + PROFILE_SYNC_INTERVAL_MS;
        log.info('periodic profile sync triggered');
        const currentGroups = scheduler.groups();
        for (const group of currentGroups) {
          await runGroupProfileSync(db, page, account.id, { id: group.id, name: group.name }).catch(
            (err) => log.warn({ group: group.name, err: err instanceof Error ? err.message : String(err) }, 'profile sync failed'),
          );
          if (shouldStop()) break;
        }
      }

      await sleep(1000);
    }
  } finally {
    stopRealtime = true;
    await fidQueue?.drain();
    await realtimeDone?.catch(() => undefined);
    await realtimePage?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await publisher.publishAccountStatus({ type: 'account-status', accountId: account.id, online: false }).catch(() => undefined);
    log.info('session offline');
  }
}

export async function startCollector(argv = process.argv.slice(2)): Promise<void> {
  const once = argv.includes('--once');
  const noHistory = argv.includes('--no-history');
  const headed = argv.includes('--headed') || argv.includes('--debug-browser');
  const headless = argv.includes('--headless');
  const config = loadConfig();
  if (noHistory) config.historyScrollPages = 0;
  if (once) config.realtimeEnabled = false;
  if (headed && headless) throw new Error('Use only one of --headed or --headless.');
  if (headed) config.headless = false;
  if (headless) config.headless = true;

  rootLogger.info({ db: config.databaseUrl, headless: config.headless, realtime: config.realtimeEnabled }, 'collector starting');
  const db = await ChatDatabase.open(config.databaseUrl);
  const publisher = await createEventPublisher(config, (message) => rootLogger.info({ msg: message }, 'event-bus'));
  let shuttingDown = false;
  const stop = () => {
    shuttingDown = true;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    const accounts = await loadRuntimeAccounts(db, config);
    if (!accounts.length) throw new Error('No enabled accounts configured.');

    if (once) {
      for (const account of accounts) await runAccountWorker(db, config, publisher, account, () => true);
      return;
    }

    // Each account runs in its own crash-recovery loop: if a browser context
    // dies or the worker throws, wait 5 s and restart it. Only permanent exit
    // is via SIGINT / SIGTERM which sets shuttingDown = true.
    await Promise.all(accounts.map((account) =>
      (async () => {
        while (!shuttingDown) {
          try {
            await runAccountWorker(db, config, publisher, account, () => shuttingDown);
            return; // clean exit (once mode or normal shutdown)
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            const cause = (error instanceof Error ? (error as { cause?: unknown }).cause : undefined);
            const causeMsg = cause instanceof Error ? cause.message : (cause != null ? String(cause) : undefined);
            rootLogger.error(
              { account: account.id, err: msg, cause: causeMsg },
              'account worker crashed — restarting in 5 s',
            );
            if (!shuttingDown) await sleep(5000);
          }
        }
      })(),
    ));
  } finally {
    await publisher.close().catch(() => undefined);
    await db.close();
  }
}
