import { existsSync, mkdirSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrowserContext, Locator, Page } from 'playwright';
import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import type { OnboardingSession } from '../../db/types.js';
import { childLogger, type Logger } from '../../logger.js';
import { queryPrimaryInfo } from '../../weibo/api.js';
import { launchWeiboContext } from '../../weibo/browser.js';
import { sleepInterruptibly } from '../../utils/navigation.js';

const SIGNIN_URL = 'https://passport.weibo.com/sso/signin';
const QR_SELECTOR = 'img[src*="qr.weibo"]';
const PHONE_INPUT_SELECTORS = [
  'input[placeholder*="手机号"]',
  'input[placeholder*="手机"]',
  'input[type="tel"]',
  'input[name*="phone" i]',
  'input[name*="mobile" i]',
  'input[node-type*="username" i]',
];
const CODE_INPUT_SELECTORS = [
  'input[placeholder*="验证码"]',
  'input[name*="code" i]',
  'input[node-type*="code" i]',
];
const SEND_CODE_RE = /获取验证码|发送验证码|获取短信验证码|重新发送|重发验证码/;

// Session lifecycle bounds (ms).
const OVERALL_TIMEOUT_MS = 4 * 60 * 1000;
const POLL_INTERVAL_MS = 2500;
const QR_REFRESH_MS = 90 * 1000;
const ACCOUNT_LEASE_TTL_SECONDS = Number(process.env.ACCOUNT_LEASE_TTL_SEC || 120);

interface AccountLeaseHandle {
  leaseKey: string;
  owner: string;
  release(): Promise<void>;
}

/**
 * Base directory that holds one persistent Chromium profile per account.
 * Defaults to ./profiles (→ /app/profiles inside the collector container, backed
 * by the weibo-profiles volume); override with WEIBO_PROFILES_DIR.
 */
export function profilesBaseDir(_config: AppConfig): string {
  return resolve(process.env.WEIBO_PROFILES_DIR || 'profiles');
}

export type OnAccountReady = (accountId: string) => void | Promise<void>;

interface DriveDeps {
  db: ChatDatabase;
  config: AppConfig;
  onReady: OnAccountReady;
}

export async function acquireOnboardingProfileSwapLease(
  db: ChatDatabase,
  uid: string,
  finalDir: string,
  sessionId: number,
): Promise<AccountLeaseHandle | undefined> {
  const existingAccount = await db.accounts.getAccount(uid);
  if (!existingAccount && !existsSync(finalDir)) return undefined;

  const leaseKey = String(existingAccount?.configId || uid);
  const owner = `${hostname()}#${process.pid}:onboarding:${sessionId}`;
  const acquired = await db.accounts.acquireAccountLease(leaseKey, owner, ACCOUNT_LEASE_TTL_SECONDS);
  if (!acquired) {
    throw new Error(
      `Cannot replace profile for account ${uid}: a collector worker currently holds the account lease. Disable or stop that worker, then retry onboarding.`,
    );
  }

  return {
    leaseKey,
    owner,
    release: () => db.accounts.releaseAccountLease(leaseKey, owner),
  };
}

/**
 * Long-running loop (one per collector) that claims pending onboarding sessions
 * and drives the browser login. Serial by construction: `claimNextPending`
 * hands out one session at a time, so we never juggle multiple login browsers.
 */
export async function runOnboardingLoop(
  db: ChatDatabase,
  config: AppConfig,
  onReady: OnAccountReady,
  shouldStop: () => boolean,
): Promise<void> {
  const log = childLogger({ module: 'onboarding' });
  log.info('onboarding loop started');
  while (!shouldStop()) {
    try {
      // Reap sessions abandoned by a crashed collector or an idle operator.
      const cutoff = Math.floor(Date.now() / 1000) - Math.ceil(OVERALL_TIMEOUT_MS / 1000);
      await db.onboarding.expireStale(cutoff).catch(() => 0);

      const session = await db.onboarding.claimNextPending();
      if (!session) {
        await sleepInterruptibly(2000, shouldStop);
        continue;
      }
      log.info({ id: session.id, mode: session.mode }, 'claimed onboarding session');
      await driveOnboarding({ db, config, onReady }, session, shouldStop, log).catch(async (err) => {
        const message = err instanceof Error ? err.message : String(err);
        log.warn({ id: session.id, err: message }, 'onboarding session failed');
        await db.onboarding.update(session.id, { status: 'failed', error: message }).catch(() => undefined);
      });
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, 'onboarding loop error');
      await sleepInterruptibly(3000, shouldStop);
    }
  }
  log.info('onboarding loop stopped');
}

async function driveOnboarding(
  deps: DriveDeps,
  session: OnboardingSession,
  shouldStop: () => boolean,
  log: Logger,
): Promise<void> {
  const { db, config } = deps;
  const base = profilesBaseDir(config);
  mkdirSync(base, { recursive: true });
  const tempDir = join(base, `onboard-${session.id}-${Date.now()}`);

  let context: BrowserContext | undefined;
  let profileSwapLease: AccountLeaseHandle | undefined;
  try {
    context = await launchWeiboContext(config, tempDir, log);
    const page = context.pages()[0] || await context.newPage();
    await page.goto(SIGNIN_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

    if (session.mode === 'qr') {
      await presentQrCode(db, session, page, log);
    } else {
      await driveSmsLogin(db, session, page, shouldStop, log);
    }

    // Poll for authoritative login on a separate page so the QR view is undisturbed.
    const verifyPage = await context.newPage();
    const uid = await waitForAuthenticated(db, session, page, verifyPage, shouldStop, log);
    if (!uid) throw new Error('login not completed before timeout');

    const primary = await queryPrimaryInfo(verifyPage).catch(() => undefined);
    const profile = primary?.profile;
    const cookies = await context.cookies();
    await context.close();
    context = undefined;

    // Move the freshly-authenticated profile to its permanent, uid-named home.
    const finalDir = join(base, uid);
    profileSwapLease = await acquireOnboardingProfileSwapLease(db, uid, finalDir, session.id);
    if (existsSync(finalDir)) await rm(finalDir, { recursive: true, force: true }).catch(() => undefined);
    await rename(tempDir, finalDir);

    await db.accounts.upsertAccount({
      accountId: uid,
      label: session.label || profile?.screen_name || profile?.name || uid,
      profileDir: finalDir,
      uid,
      screenName: profile?.screen_name || profile?.name,
      avatarUrl: profile?.profileImageUrl as string | undefined,
      enabled: true,
      rawJson: primary,
    });
    await db.accounts.updateAccountCookies(uid, cookies).catch(() => undefined);
    await db.onboarding.update(session.id, {
      status: 'success', accountId: uid, profileDir: finalDir, qrImage: null, error: null,
    });
    log.info({ id: session.id, uid, screenName: profile?.screen_name }, 'onboarding succeeded');

    if (profileSwapLease) {
      await profileSwapLease.release().catch(() => undefined);
      profileSwapLease = undefined;
    }
    await deps.onReady(uid);
  } finally {
    if (context) await context.close().catch(() => undefined);
    await profileSwapLease?.release().catch(() => undefined);
    // Clean up the temp dir if login never completed (success path renamed it away).
    if (existsSync(tempDir)) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function presentQrCode(db: ChatDatabase, session: OnboardingSession, page: Page, log: Logger): Promise<void> {
  const img = page.locator(QR_SELECTOR).first();
  await img.waitFor({ state: 'visible', timeout: 20000 });
  await waitForQrPainted(img);
  const dataUrl = await captureQr(img);
  await db.onboarding.update(session.id, {
    status: 'awaiting_scan',
    qrImage: dataUrl,
    qrExpiresAt: Math.floor(Date.now() / 1000) + Math.ceil(QR_REFRESH_MS / 1000),
  });
  log.info({ id: session.id }, 'QR presented, awaiting scan');
}

/**
 * Poll until the remote QR bitmap has actually decoded to a real size — the
 * element becomes "visible" and `complete` well before the QR paints, so an
 * immediate screenshot yields a blank ~1px box. (String eval avoids esbuild's
 * __name injection in the page context.)
 */
async function waitForQrPainted(img: import('playwright').Locator): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    const w = await img.evaluate(`(el) => el.naturalWidth || 0`).catch(() => 0);
    if (typeof w === 'number' && w >= 100) return;
    await img.page().waitForTimeout(200);
  }
}

async function captureQr(img: import('playwright').Locator): Promise<string> {
  const buffer = await img.screenshot({ type: 'png' });
  return `data:image/png;base64,${buffer.toString('base64')}`;
}

async function driveSmsLogin(
  db: ChatDatabase,
  session: OnboardingSession,
  page: Page,
  shouldStop: () => boolean,
  log: Logger,
): Promise<void> {
  if (!session.phone) throw new Error('SMS onboarding requires a phone number');
  await fillFirstAvailable(page, PHONE_INPUT_SELECTORS, session.phone, 'phone number');
  let lastCodeRequestedAt = await requestSmsCode(db, session.id, page);
  log.info({ id: session.id }, 'SMS code requested, awaiting relay');

  // Wait for the operator to relay the code via the viewer, then submit.
  const deadline = Date.now() + OVERALL_TIMEOUT_MS;
  while (Date.now() < deadline && !shouldStop()) {
    const fresh = await db.onboarding.getSession(session.id);
    if (!fresh || fresh.status === 'canceled') throw new Error('session canceled');
    if (fresh.smsResendRequestedAt && fresh.smsResendRequestedAt > lastCodeRequestedAt) {
      lastCodeRequestedAt = await requestSmsCode(db, session.id, page);
      log.info({ id: session.id }, 'SMS code resent, awaiting relay');
    }
    if (fresh.codeInput) {
      await fillFirstAvailable(page, CODE_INPUT_SELECTORS, fresh.codeInput, 'SMS code');
      await page.getByText('登录/注册').first().click({ timeout: 8000 }).catch(() => undefined);
      await db.onboarding.update(session.id, { codeInput: null });
      return;
    }
    await sleepInterruptibly(POLL_INTERVAL_MS, shouldStop);
  }
  throw new Error('SMS code not relayed before timeout');
}

async function requestSmsCode(db: ChatDatabase, sessionId: number, page: Page): Promise<number> {
  await clickSendCode(page);
  const now = Math.floor(Date.now() / 1000);
  await db.onboarding.update(sessionId, {
    status: 'awaiting_code',
    codeRequestedAt: now,
    error: null,
  });
  return now;
}

async function fillFirstAvailable(page: Page, selectors: string[], value: string, fieldName: string): Promise<void> {
  for (const selector of selectors) {
    const input = page.locator(selector).first();
    if (await isUsable(input)) {
      await input.fill(value, { timeout: 5000 });
      return;
    }
  }
  throw new Error(`could not find Weibo ${fieldName} input`);
}

async function clickSendCode(page: Page): Promise<void> {
  const candidates: Locator[] = [
    page.getByRole('button', { name: SEND_CODE_RE }).first(),
    page.getByText(SEND_CODE_RE).first(),
  ];
  for (const candidate of candidates) {
    if (await isUsable(candidate)) {
      await candidate.click({ timeout: 5000 });
      return;
    }
  }
  throw new Error('could not find Weibo SMS verification-code button');
}

async function isUsable(locator: Locator): Promise<boolean> {
  try {
    await locator.waitFor({ state: 'visible', timeout: 3000 });
    return await locator.isEnabled({ timeout: 1000 }).catch(() => true);
  } catch {
    return false;
  }
}

/**
 * Poll the chat API (on a background page) until a real profile id appears —
 * the only reliable login signal, since guests already carry SUB/SUBP cookies.
 * In QR mode we also refresh the QR image as it ages.
 */
async function waitForAuthenticated(
  db: ChatDatabase,
  session: OnboardingSession,
  loginPage: Page,
  verifyPage: Page,
  shouldStop: () => boolean,
  log: Logger,
): Promise<string | undefined> {
  const deadline = Date.now() + OVERALL_TIMEOUT_MS;
  let nextQrRefreshAt = Date.now() + QR_REFRESH_MS;

  while (Date.now() < deadline && !shouldStop()) {
    const fresh = await db.onboarding.getSession(session.id);
    if (!fresh || fresh.status === 'canceled') return undefined;

    try {
      await verifyPage.goto('https://api.weibo.com/chat', { waitUntil: 'domcontentloaded', timeout: 15000 });
      const primary = await queryPrimaryInfo(verifyPage);
      const id = primary?.profile?.id;
      if (id != null) return String(id);
    } catch {
      // not logged in yet
    }

    if (session.mode === 'qr' && Date.now() >= nextQrRefreshAt) {
      nextQrRefreshAt = Date.now() + QR_REFRESH_MS;
      const img = loginPage.locator(QR_SELECTOR).first();
      if (await img.isVisible().catch(() => false)) {
        await db.onboarding.update(session.id, {
          qrImage: await captureQr(img),
          qrExpiresAt: Math.floor(Date.now() / 1000) + Math.ceil(QR_REFRESH_MS / 1000),
        }).catch(() => undefined);
        log.info({ id: session.id }, 'refreshed QR image');
      }
    }

    await sleepInterruptibly(POLL_INTERVAL_MS, shouldStop);
  }
  return undefined;
}
