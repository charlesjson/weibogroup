import type { AccountSessionGovernor, SessionRecoveryToken } from './governor.js';
import type { Page } from 'playwright';
import type { AppConfig } from '../../config.js';
import { rootLogger, type Logger } from '../../logger.js';
import { WeiboApiError } from '../../weibo/api.js';
import { gotoWithRetry, sleepInterruptibly } from '../../utils/navigation.js';
import { randInt } from '../../utils/random.js';
import { isRecord } from '../../utils/helpers.js';

const collectorLog: Logger = rootLogger.child({ module: 'collector' });

export type CookieEntry = { name?: string; value?: string; domain?: string; expires?: number };

export function isChatUiLoggedInText(bodyText: string): boolean {
  return /聊天|消息|联系人|群/.test(bodyText) && !/扫码登录|账号登录|请输入手机号|验证码/.test(bodyText);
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
      if (!(await sleepInterruptibly(randInt(4000, 8000), shouldStop))) return;
      await gotoWithRetry(refreshPage, config.chatUrl, 3, 'collector-login-refresh', shouldStop);
      await sleepInterruptibly(randInt(3000, 6000), shouldStop);
      return;
    } finally {
      await refreshPage?.close().catch(() => undefined);
    }
  }
  await page.goto('https://weibo.com', { waitUntil: 'domcontentloaded', timeout: 15000 });
  if (!(await sleepInterruptibly(randInt(4000, 8000), shouldStop))) return;
  await gotoWithRetry(page, config.chatUrl, 3, 'collector-login-refresh', shouldStop);
  await sleepInterruptibly(randInt(3000, 6000), shouldStop);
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
