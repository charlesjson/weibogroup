import type { BrowserContext, Page } from 'playwright';
import { launchWeiboContext } from '../weibo/browser.js';
import { loadConfig, type AccountConfig, type AppConfig, type TargetGroupConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { createEventPublisher, type EventPublisher } from '../event-bus.js';
import { childLogger, rootLogger, type Logger } from '../logger.js';
import { runRealtimeListener } from '../weibo/realtime.js';
import { queryContacts, queryFileMeta, queryGroupMessages, queryPrimaryInfo, type WeiboMessage } from '../weibo/api.js';
import { runGroupProfileSync } from './profile-scraper.js';
import { gotoWithRetry, sleep } from '../utils/navigation.js';
import { compareMessageId } from '../utils/message-id.js';
import { isRecord } from '../utils/helpers.js';
import { persistBatch, type PersistBatchResult } from '../weibo/persist.js';
import { syncConfiguredGroupTracking } from './group-tracking.js';
import { sendTelegramAlert, type ProxyConfig } from './telegram-notifier.js';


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

async function waitForLogin(page: Page, config: AppConfig): Promise<void> {
  await gotoWithRetry(page, config.chatUrl, 6, 'collector');

  for (let i = 0; i < 180; i += 1) {
    const bodyText = await page.locator('body').innerText({ timeout: 3000 }).catch(() => '');
    if (/聊天|消息|联系人|群/.test(bodyText) && !/扫码登录|账号登录|请输入手机号|验证码/.test(bodyText)) return;
    if (config.headless) throw new Error('Not logged in and headless=true. Run with --headed once and login in the browser window.');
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
    const existing = await db.getAccountByConfigId(account.id);
    const effectiveId = existing ? String(existing.accountId) : account.id;
    await db.upsertAccount({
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

  const accounts = (await db.listAccounts())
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

  await db.upsertAccount({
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

async function syncAccountCookies(db: ChatDatabase, context: BrowserContext, accountId: string, log?: Logger): Promise<void> {
  const cookies = await context.cookies([
    'https://weibo.com',
    'https://api.weibo.com',
    'https://upload.api.weibo.com',
    'https://web.im.weibo.com',
  ]);
  await db.updateAccountCookies(accountId, cookies);
  log?.info({ count: cookies.length }, 'cookies synced');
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
    await db.upsertGroup(account.id, String(id), String(name), user, false);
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

  const pruned = await db.pruneNonGroupConversations(account.id);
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

  const groups = (await db.trackedGroups(account.id)).map((group) => ({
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
      const thumbUrl = metaRecord.thumbnail_600 ?? metaRecord.thumbnail_240;
      for (const messageId of messageIds) {
        await db.upsertAsset({
          accountId,
          groupId,
          messageId,
          assetType: 'fid',
          assetKey: fid,
          url: thumbUrl != null ? String(thumbUrl) : undefined,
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

// ── Keyword alert helpers ──────────────────────────────────────────────────

let keywordCache: Set<string> = new Set();
let keywordCacheRefreshedAt = 0;
// telegram bots cached from DB
interface CachedBot {
  botToken: string;
  chatId: string;
  targetChats: string;
  keywords: string;
  messageTemplate: string;
  proxy?: ProxyConfig;
  filterAccounts: string;
  filterGroups: string;
}
let tgBots: CachedBot[] = [];
let tgConfigRefreshedAt = 0;

async function refreshKeywordCache(db: ChatDatabase): Promise<void> {
  const now = Date.now();
  if (now - keywordCacheRefreshedAt < 60_000) return;
  try {
    const keywords = await db.getEnabledKeywords();
    keywordCache = new Set(keywords);
    keywordCacheRefreshedAt = now;
  } catch {
    // stale cache is better than crashing
  }
}

async function refreshTelegramConfig(db: ChatDatabase): Promise<void> {
  const now = Date.now();
  if (now - tgConfigRefreshedAt < 60_000) return;
  try {
    const bots = await db.listEnabledTelegramBots();
    tgBots = bots.map((b) => {
      const proxy: ProxyConfig | undefined =
        (b.proxyType === 'http' || b.proxyType === 'socks5') && b.proxyHost && b.proxyPort
          ? {
              type: b.proxyType,
              host: b.proxyHost,
              port: b.proxyPort,
              username: b.proxyUsername || undefined,
              password: b.proxyPassword || undefined,
            }
          : undefined;
      return {
          botToken: b.botToken,
          chatId: b.chatId,
          targetChats: b.targetChats,
          keywords: b.keywords,
          messageTemplate: b.messageTemplate,
          proxy,
          filterAccounts: b.filterAccounts,
          filterGroups: b.filterGroups,
        };
    });
    tgConfigRefreshedAt = now;
  } catch {
    // stale cache is better than crashing
  }
}

function parseDelimitedList(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function matchKeywords(content: string, keywords: Iterable<string>): string[] {
  const matched: string[] = [];
  for (const keyword of keywords) {
    if (content.includes(keyword)) matched.push(keyword);
  }
  return matched;
}

async function notifyKeywordHits(
  group: ResolvedGroup,
  messages: WeiboMessage[],
  savedMessageIds: Set<string>,
): Promise<void> {
  if (tgBots.length === 0) return;
  for (const msg of messages) {
    const messageId = String(msg.mid ?? msg.id ?? '');
    if (!messageId || !savedMessageIds.has(messageId)) continue;
    const content = String(msg.content || '');
    if (!content) continue;
    const fromUser = msg.from_user as Record<string, unknown> | undefined;
    const senderName = String(fromUser?.screen_name ?? fromUser?.name ?? msg.from_uid ?? '');
    const deliveries: Promise<void>[] = [];
    for (const bot of tgBots) {
      // Filter by account
      if (bot.filterAccounts) {
        const allowed = bot.filterAccounts.split(',').map((s) => s.trim()).filter(Boolean);
        if (allowed.length > 0 && !allowed.includes(group.accountId)) continue;
      }
      // Filter by group
      if (bot.filterGroups) {
        const allowed = bot.filterGroups.split(',').map((s) => s.trim()).filter(Boolean);
        if (allowed.length > 0 && !allowed.includes(group.name)) continue;
      }
      const botKeywords = parseDelimitedList(bot.keywords);
      const matchedGlobalKeywords = matchKeywords(content, keywordCache);
      const matchedBotKeywords = matchKeywords(content, botKeywords);
      const matchedKeywords = [...new Set([...matchedGlobalKeywords, ...matchedBotKeywords])];
      if (matchedKeywords.length === 0) continue;

      const targets = parseDelimitedList(bot.targetChats || bot.chatId);
      if (targets.length === 0) continue;

      for (const target of targets) {
        deliveries.push(sendTelegramAlert(bot.botToken, target, {
          matchedKeywords,
          senderName,
          content: String(msg.content || ''),
          groupName: group.name,
          messageTime: typeof msg.time === 'number' ? msg.time : Math.floor(Date.now() / 1000),
        }, bot.proxy, bot.messageTemplate));
      }
    }
    if (deliveries.length > 0) await Promise.allSettled(deliveries);
  }
}

/**
 * Persist a batch of messages to the DB. Fid metadata is enqueued to the
 * bounded background queue instead of blocking the caller.
 */
async function persistMessages(
  db: ChatDatabase,
  config: AppConfig,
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

  await db.updateState(group.accountId, group.id, {
    lastPollAt: Math.floor(Date.now() / 1000),
  });

  // Check keyword alerts after persist (fire-and-forget — errors are logged internally)
  if (result.saved > 0) {
    await Promise.all([refreshTelegramConfig(db), refreshKeywordCache(db)]);
    if (tgBots.length > 0) {
      notifyKeywordHits(group, messages, result.savedMessageIds).catch(() => undefined);
    }
  }

  return result;
}

async function crawlHistory(db: ChatDatabase, page: Page, config: AppConfig, group: ResolvedGroup, fidQueue: ReturnType<typeof createFidWorkQueue>, log: Logger): Promise<void> {
  // Always start from the actual oldest message in the DB (not a cached value), so
  // every restart continues exactly where the previous history crawl left off.
  let max = await db.oldestMessageId(group.accountId, group.id) || '0';

  for (let pageNo = 0; pageNo < config.historyScrollPages; pageNo += 1) {
    const apiResult = await queryGroupMessages(page, group.id, max, config.queryCount);
    const messages = apiResult.messages || [];
    if (!messages.length) break;

    const p = await persistMessages(db, config, group, messages, fidQueue);
    log.info({ page: pageNo + 1, fetched: messages.length, saved: p.saved, oldest: p.oldestMid }, 'history page');

    if (!p.oldestMid || p.oldestMid === max) break;
    max = p.oldestMid;
    await db.updateState(group.accountId, group.id, { oldestMid: p.oldestMid, lastHistoryAt: Math.floor(Date.now() / 1000) });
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
  const p = await persistMessages(db, config, group, messages, fidQueue);
  log.info({ source, fetched: messages.length, saved: p.saved, newest: p.newestMid ?? null }, 'latest poll');
  if (p.saved > 0) await publishLatestUpdate(publisher, group, p, source);
}

async function initSessionAndQueueGapFills(db: ChatDatabase, page: Page, config: AppConfig, publisher: EventPublisher, group: ResolvedGroup, fidQueue: ReturnType<typeof createFidWorkQueue>, log: Logger): Promise<void> {
  const result = await queryGroupMessages(page, group.id, '0', config.queryCount);
  const messages = result.messages || [];
  if (!messages.length) return;

  // Save first page. newestMid gets MAX semantics → A_new is pinned immediately.
  const p = await persistMessages(db, config, group, messages, fidQueue);
  if (p.saved > 0) await publishLatestUpdate(publisher, group, p, 'startup');

  if (!p.newestMid || !p.oldestMid) return;

  // Record this startup as a new session row: A = newest now, B = oldest in first page.
  // B will decrease toward A of the previous session as the catch-up job runs.
  const session = await db.createSession(group.accountId, group.id, p.newestMid, p.oldestMid);
  log.info({ sessionId: session.id, newest: p.newestMid, oldest: p.oldestMid }, 'session created');

  // Detect gaps between every pair of adjacent sessions and queue fill jobs.
  const gaps = await db.findGaps(group.accountId, group.id);
  for (const gap of gaps) {
    const existing = await db.getActiveCatchupJobForSession(gap.sessionId);
    if (existing) {
      log.info({ sessionId: gap.sessionId, jobId: existing.id }, 'catch-up already active');
      continue;
    }
    const job = await db.enqueueCatchupJob({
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
    const job = await db.claimNextHistoryJob(account.id);
    if (!job) return;

    const groupRow = (await db.listGroups(account.id)).find((row) => String(row.groupId) === job.groupId);
    const group: ResolvedGroup = {
      accountId: account.id,
      id: job.groupId,
      name: String(groupRow?.name ?? job.groupId),
    };
    const state = await db.getState(account.id, group.id);
    let cursor = job.cursorMid || state.oldestMid || await db.oldestMessageId(account.id, group.id) || '0';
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
        const p = await persistMessages(db, config, group, messages, fidQueue);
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
          await db.updateHistoryJobCursor(job.id, cursor);
          if (job.sessionId != null) await db.updateSessionOldest(job.sessionId, cursor);
        } else {
          await db.updateState(group.accountId, group.id, {
            oldestMid: cursor,
            lastHistoryAt: Math.floor(Date.now() / 1000),
          });
        }

        if (pageNo + 1 < job.requestedPages) await page.waitForTimeout(1200);
      }

      const completed = await db.completeHistoryJob(job.id, {
        fetchedCount,
        savedCount,
        exhausted,
        cursorMid: cursor,
      });

      // For catch-up jobs: seal gap_filled_at so findGaps() stops treating this pair as a gap.
      if (job.jobKind === 'catchup' && exhausted && job.sessionId != null) {
        await db.sealGap(job.sessionId);
        jobLog.info({ sessionId: job.sessionId, target: job.targetMid, cursor: job.cursorMid, fetchedCount, savedCount }, 'gap sealed');
      }

      if (savedCount > 0) {
        await publisher.publishGroupUpdated({
          type: 'group-updated',
          accountId: group.accountId,
          groupId: group.id,
          newestMessageId: await db.newestMessageId(group.accountId, group.id),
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
      jobLog.warn({ err: message }, 'history job failed');
      const failed = await db.failHistoryJob(job.id, message);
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
      await db.renameAccount(account.id, userId);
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

    await db.resetRunningJobs(account.id);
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
      log.info('starting realtime listener');
      realtimePage = await context.newPage();
      await realtimePage.goto(config.chatUrl, { waitUntil: 'domcontentloaded' });
      realtimeDone = runRealtimeListener(realtimePage, {
        userId,
        isTrackedGroup: (groupId) => scheduler.has(groupId),
        connectTimeoutMs: config.realtimeConnectTimeoutMs,
        shouldStop: () => stopRealtime || shouldStop(),
        log,
        onGroupEvent: async (event) => {
          log.info({ groupId: event.groupId, version: event.currentVersion }, 'realtime group event');
          await scheduler.trigger(event.groupId, event.currentVersion ? `realtime:${event.currentVersion}` : 'realtime');
        },
      });
    }

    const PROFILE_SYNC_INTERVAL_MS = 60 * 60 * 1000;
    const HEARTBEAT_INTERVAL_MS = 30_000;
    let nextPollAt = Date.now() + config.pollIntervalMs;
    let nextProfileSyncAt = Date.now() + PROFILE_SYNC_INTERVAL_MS;
    let nextHeartbeatAt = Date.now() + HEARTBEAT_INTERVAL_MS;

    while (!shouldStop()) {
      await processHistoryJobs(db, page, config, publisher, account, fidQueue, shouldStop, log).catch((error) => {
        log.warn({ err: error instanceof Error ? error.message : String(error) }, 'history job loop error');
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
            rootLogger.error(
              { account: account.id, err: error instanceof Error ? error.message : String(error) },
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
