import type { AccountSessionGovernor, SessionRecoveryToken } from './governor.js';
import type { BrowserContext, Page } from 'playwright';
import type { AppConfig } from '../../config.js';
import { ChatDatabase } from '../../db/index.js';
import { rootLogger, type Logger } from '../../logger.js';
import { queryPrimaryInfo, WeiboApiError } from '../../weibo/api.js';
import { gotoWithRetry, sleepInterruptibly } from '../../utils/navigation.js';
import { randInt } from '../../utils/random.js';
import { isRecord } from '../../utils/helpers.js';
import type { RuntimeAccount } from './types.js';

const collectorLog: Logger = rootLogger.child({ module: 'collector' });

export type CookieEntry = { name?: string; value?: string; domain?: string; expires?: number };

export const randomInt: typeof randInt = randInt;

function shuffle<T>(items: T[]): T[] {
  const copy: T[] = [...items];
  for (let i: number = copy.length - 1; i > 0; i -= 1) {
    const j: number = randInt(0, i);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function isChatUiLoggedInText(bodyText: string): boolean {
  return /聊天|消息|联系人|群/.test(bodyText) && !/扫码登录|账号登录|请输入手机号|验证码/.test(bodyText);
}

async function collectWeiboPostUrls(page: Page): Promise<string[]> {
  const postHrefPatterns: RegExp[] = [
    /\/detail\/[A-Za-z0-9]+(?:[/?#]|$)/,
    /\/status\/[A-Za-z0-9]+(?:[/?#]|$)/,
    /\/\d+\/[A-Za-z0-9]+(?:[/?#]|$)/,
  ];

  const patternSources: string = JSON.stringify(postHrefPatterns.map((r) => r.source));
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

async function browseRandomWeiboPosts(page: Page, log: Logger, shouldStop?: () => boolean): Promise<number> {
  if (shouldStop?.()) return 0;
  const postUrls: string[] = shuffle(await collectWeiboPostUrls(page));
  if (postUrls.length === 0) return 0;

  const visitCount: number = Math.min(postUrls.length, randomInt(2, 4));
  let visited: number = 0;

  for (const postUrl of postUrls.slice(0, visitCount)) {
    if (shouldStop?.()) break;
    try {
      await page.goto(postUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
      visited += 1;
      if (!(await sleepInterruptibly(randomInt(2000, 5000), shouldStop))) break;
    } catch (error: unknown) {
      log.warn(
        { err: error instanceof Error ? error.message : String(error), postUrl },
        'random weibo post browse failed',
      );
    }
  }

  return visited;
}

/**
 * Re-run the browser cookie refresh used by headless startup login recovery.
 *
 * Uses a dedicated temporary page in the same BrowserContext so concurrent
 * in-page requests on the shared chat page (latest polls / FID metadata) are
 * never disrupted by navigating the chat page away from api.weibo.com.
 */
export async function refreshLoginSession(
  page: Page,
  config: AppConfig,
  shouldStop?: () => boolean,
): Promise<void> {
  collectorLog.info('chat UI visible but API auth failed — refreshing Weibo session');
  if (typeof page.context === 'function') {
    let refreshPage: Page | undefined;
    try {
      refreshPage = await page.context().newPage();
      await refreshPage.goto('https://weibo.com', { waitUntil: 'domcontentloaded', timeout: 15000 });
      if (!(await sleepInterruptibly(randomInt(4000, 8000), shouldStop))) return;
      await gotoWithRetry(refreshPage, config.chatUrl, 3, 'collector-login-refresh', shouldStop);
      await sleepInterruptibly(randomInt(3000, 6000), shouldStop);
      return;
    } finally {
      await refreshPage?.close().catch(() => undefined);
    }
  }
  await page.goto('https://weibo.com', { waitUntil: 'domcontentloaded', timeout: 15000 });
  if (!(await sleepInterruptibly(randomInt(4000, 8000), shouldStop))) return;
  await gotoWithRetry(page, config.chatUrl, 3, 'collector-login-refresh', shouldStop);
  await sleepInterruptibly(randomInt(3000, 6000), shouldStop);
}

async function tryRefreshLoginSession(
  page: Page,
  config: AppConfig,
  shouldStop?: () => boolean,
): Promise<void> {
  try {
    await refreshLoginSession(page, config, shouldStop);
  } catch (err: unknown) {
    collectorLog.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'Weibo session refresh during login failed',
    );
    if (shouldStop?.()) return;
    await gotoWithRetry(page, config.chatUrl, 2, 'collector-login-refresh-recover', shouldStop).catch(
      (recoverErr: unknown) => {
        collectorLog.warn(
          { err: recoverErr instanceof Error ? recoverErr.message : String(recoverErr) },
          'Weibo chat recovery after login refresh failed',
        );
      },
    );
  }
}

export function summarizePrimaryInfo(primary: unknown): Record<string, unknown> {
  if (!isRecord(primary)) return { shape: typeof primary };
  const profile: Record<string, unknown> | undefined = isRecord(primary.profile)
    ? primary.profile
    : undefined;
  return {
    keys: Object.keys(primary).slice(0, 12),
    hasProfile: Boolean(profile),
    profileIdPresent: profile?.id != null,
    result: primary.result,
    errorCode: primary.error_code ?? primary.errno ?? primary.code,
    error: primary.error ?? primary.errmsg ?? primary.message,
  };
}

export async function waitForLogin(page: Page, config: AppConfig, shouldStop?: () => boolean): Promise<void> {
  await gotoWithRetry(page, config.chatUrl, 6, 'collector', shouldStop);

  // Headless: SPA may take a few seconds to render after navigation, so we retry
  // a handful of times before giving up. Headed: wait up to ~9 min for manual login.
  const maxRetries: 16 | 180 = config.headless ? 16 : 180;
  let silentRefreshAttempted: boolean = false;

  for (let i: number = 0; i < maxRetries; i += 1) {
    if (shouldStop?.()) throw new Error('Stopped while waiting for Weibo login.');
    const bodyText: string = await page
      .locator('body')
      .innerText({ timeout: 3000 })
      .catch(() => '');
    if (isChatUiLoggedInText(bodyText)) {
      try {
        const primary: Awaited<ReturnType<typeof queryPrimaryInfo>> = await queryPrimaryInfo(page);
        if (primary?.profile?.id != null) return;
        collectorLog.info({ primary: summarizePrimaryInfo(primary) }, 'chat UI visible but API auth failed');
        if (config.headless && !silentRefreshAttempted) {
          silentRefreshAttempted = true;
          await tryRefreshLoginSession(page, config, shouldStop);
          continue;
        }
      } catch (err: unknown) {
        collectorLog.info(
          { err: err instanceof Error ? err.message : String(err) },
          'chat UI visible but API call failed',
        );
        if (config.headless && !silentRefreshAttempted) {
          silentRefreshAttempted = true;
          await tryRefreshLoginSession(page, config, shouldStop);
          continue;
        }
      }
    }
    if (config.headless && i === maxRetries - 1) {
      throw new Error(
        'Not logged in and headless=true. Run with --headed once and login in the browser window.',
      );
    }
    collectorLog.info('waiting for Weibo login in the browser window');
    if (!(await sleepInterruptibly(3000, shouldStop))) {
      throw new Error('Stopped while waiting for Weibo login.');
    }
  }

  throw new Error('Timed out waiting for Weibo login.');
}

export async function syncAccountProfile(
  db: ChatDatabase,
  page: Page,
  account: RuntimeAccount,
  log: Logger,
): Promise<string | undefined> {
  log.info('syncing account profile');
  const primary: Awaited<ReturnType<typeof queryPrimaryInfo>> = await queryPrimaryInfo(page);
  const profile: typeof primary.profile = primary.profile;
  const uid: string | undefined = profile?.id == null ? undefined : String(profile.id);

  await db.accounts.upsertAccount({
    accountId: account.id,
    ownerUserId: account.ownerUserId,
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

export function diffCookies(
  storedList: CookieEntry[],
  currentList: CookieEntry[],
): {
  added: Array<string | undefined>;
  removed: Array<string | undefined>;
  changed: Array<string | undefined>;
} {
  const key = (c: CookieEntry): string => `${c.name ?? '?'}@${c.domain ?? '?'}`;
  const storedMap: Map<string, CookieEntry> = new Map(storedList.map((c) => [key(c), c]));
  const currentMap: Map<string, CookieEntry> = new Map(currentList.map((c) => [key(c), c]));

  const added: (string | undefined)[] = currentList.filter((c) => !storedMap.has(key(c))).map((c) => c.name);
  const removed: (string | undefined)[] = storedList
    .filter((c) => !currentMap.has(key(c)))
    .map((c) => c.name);
  const changed: (string | undefined)[] = currentList
    .filter((c) => {
      const prev: CookieEntry | undefined = storedMap.get(key(c));
      return prev && String(prev.value ?? '') !== String(c.value ?? '');
    })
    .map((c) => c.name);

  return { added, removed, changed };
}

export async function syncAccountCookies(
  db: ChatDatabase,
  context: BrowserContext,
  accountId: string,
  log?: Logger,
): Promise<void> {
  const cookies: Awaited<ReturnType<typeof context.cookies>> = await context.cookies([
    'https://weibo.com',
    'https://api.weibo.com',
    'https://upload.api.weibo.com',
    'https://web.im.weibo.com',
  ]);

  const currentJson: string = JSON.stringify(cookies);
  const account: Record<string, unknown> | undefined = await db.accounts.getAccount(accountId);
  const storedJson: string = typeof account?.cookiesJson === 'string' ? account.cookiesJson : '';

  if (currentJson === storedJson) return;

  await db.accounts.updateAccountCookies(accountId, cookies);

  // Diff is best-effort logging only; the cookies are already persisted above, so a
  // corrupt stored blob must never abort this function. Fall back to an empty baseline.
  let storedList: CookieEntry[] = [];
  if (storedJson) {
    try {
      storedList = JSON.parse(storedJson);
    } catch {
      storedList = [];
    }
  }
  const currentList: CookieEntry[] = cookies as CookieEntry[];
  const { added, removed, changed }: ReturnType<typeof diffCookies> = diffCookies(storedList, currentList);

  (log ?? collectorLog).info({ count: cookies.length, added, removed, changed }, '🍪 cookies updated');
}

export async function refreshSessionViaWeibo(
  context: BrowserContext,
  db: ChatDatabase,
  accountId: string,
  log: Logger,
  intervalMs?: number,
  shouldStop?: () => boolean,
): Promise<void> {
  if (shouldStop?.()) return;
  let refreshPage: Page | undefined;
  try {
    refreshPage = await context.newPage();
    await refreshPage.goto('https://weibo.com', { waitUntil: 'domcontentloaded', timeout: 15000 });
    if (!(await sleepInterruptibly(randomInt(4000, 8000), shouldStop))) return;
    const browsedPosts: number = await browseRandomWeiboPosts(refreshPage, log, shouldStop).catch(
      (err: unknown) => {
        log.warn({ err: err instanceof Error ? err.message : String(err) }, 'random weibo browsing failed');
        return 0;
      },
    );
    if (shouldStop?.()) return;
    await refreshPage
      .goto('https://weibo.com', { waitUntil: 'domcontentloaded', timeout: 15000 })
      .catch(() => undefined);
    if (!(await sleepInterruptibly(randomInt(6000, 10000), shouldStop))) return;
    await syncAccountCookies(db, context, accountId).catch(() => undefined);
    log.info({ intervalMs, browsedPosts }, 'session refreshed via weibo.com');
  } catch (err: unknown) {
    if (!shouldStop?.()) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, 'session refresh failed');
    }
  } finally {
    await refreshPage?.close().catch(() => undefined);
  }
}

export interface SessionProbeRecoveryActions {
  /** Re-run the browser navigation used by headless startup login recovery. */
  refreshSession: () => Promise<void>;
  /** Persist the browser context cookies after the refresh navigation. */
  syncCookies: () => Promise<void>;
  /** Query and validate the authenticated primary profile. */
  queryPrimaryInfo: () => Promise<unknown>;
}

function hasAuthenticatedPrimaryProfile(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.profile)) return false;
  return value.profile.id != null;
}

/**
 * Recover an inconclusive runtime session probe using the startup browser
 * refresh flow.  Only a Weibo `malformed` probe is eligible: explicit auth or
 * risk-control responses stay latched in their existing governor state.
 *
 * The governor is reopened when any refresh/cookie/profile step fails.  This
 * preserves the normal cooldown boundary and prevents maintenance from
 * navigating once per second while the session is still unhealthy.
 */
export async function recoverSessionAfterProbeFailure(
  governor: AccountSessionGovernor,
  error: unknown,
  actions: SessionProbeRecoveryActions,
): Promise<boolean> {
  if (
    !(error instanceof WeiboApiError) ||
    error.code !== 'malformed' ||
    governor.sessionStatus === 'needs-login'
  ) {
    return false;
  }

  // The probe has moved the breaker to half-open.  Close that race before
  // touching the browser: callers sharing the governor must stay paused until
  // the refreshed cookies and profile have been validated.
  const recoveryToken: SessionRecoveryToken | undefined = governor.beginSessionRecovery();
  // A malformed probe is recoverable only at the enforce-mode half-open
  // boundary.  If another caller already owns/changed that boundary, do not
  // touch the browser or mutate its governor state.
  if (recoveryToken === undefined) return false;
  try {
    await actions.refreshSession();
    await actions.syncCookies();
    const primary: unknown = await actions.queryPrimaryInfo();
    if (!hasAuthenticatedPrimaryProfile(primary)) {
      throw new Error('session recovery profile probe did not return an authenticated profile');
    }
  } catch (recoveryError: unknown) {
    if (recoveryError instanceof WeiboApiError && recoveryError.code === 'auth') {
      governor.recordConfirmedAuthFailure();
      return false;
    }
    governor.recordProbeRecoveryFailure(recoveryToken);
    return false;
  }

  return governor.recoverSession(recoveryToken);
}
