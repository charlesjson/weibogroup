import { existsSync, mkdirSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrowserContext, Locator, Page } from 'playwright';
import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import type { OnboardingSession } from '../../db/types.js';
import { childLogger, type Logger } from '../../logger.js';
import { queryPrimaryInfo, type PrimaryInfoResult } from '../../weibo/api.js';
import { launchWeiboContext } from '../../weibo/browser.js';
import { sleepInterruptibly } from '../../utils/navigation.js';
import { parseVerificationActionJson, type VerificationAction } from '../verification-action.js';
import {
  discardStagedAccountProfiles,
  discardStagedProfileDirectory,
  restoreStagedProfileDirectory,
  stageAccountProfileDirectory,
  type StagedProfileDirectory,
} from '../account-profile.js';

const SIGNIN_URL = 'https://passport.weibo.com/sso/signin' satisfies string;
const QR_SELECTOR = 'img[src*="qr.weibo"]' satisfies string;
const PHONE_INPUT_SELECTORS: string[] = [
  'input[placeholder*="手机号"]',
  'input[placeholder*="手机"]',
  'input[type="tel"]',
  'input[name*="phone" i]',
  'input[name*="mobile" i]',
  'input[node-type*="username" i]',
];
const CODE_INPUT_SELECTORS: string[] = [
  'input[placeholder*="验证码"]',
  'input[name*="code" i]',
  'input[node-type*="code" i]',
];
const SEND_CODE_RE: RegExp = /获取验证码|发送验证码|获取短信验证码|重新发送|重发验证码/;
const QR_LOGIN_RE: RegExp = /二维码|扫码登录|扫码|QR/i;
const HUMAN_VERIFICATION_TEXT_RE: RegExp =
  /人机验证|安全验证|身份验证|请完成验证|请先完成验证|拖动.*滑块|按住.*滑块|滑块验证|captcha|geetest|verify/i;
const HUMAN_VERIFICATION_SELECTORS: string[] = [
  'iframe[src*="captcha" i]',
  'iframe[src*="geetest" i]',
  'iframe[src*="verify" i]',
  '[id*="captcha" i]',
  '[class*="captcha" i]',
  '[id*="geetest" i]',
  '[class*="geetest" i]',
  '[class*="slider" i]',
  '[class*="verify" i]',
];
const HUMAN_VERIFY_START_RE: RegExp = /点击.*验证|开始验证|立即验证|安全验证|人机验证|verify|captcha/i;
const HUMAN_SLIDER_HANDLE_SELECTORS: string[] = [
  '.geetest_slider_button',
  '.geetest_btn',
  '.geetest_slider .geetest_btn',
  '[class*="geetest"][class*="button" i]',
  '[class*="slider"][class*="button" i]',
  '[class*="slider"][class*="btn" i]',
  '[class*="slide"][class*="button" i]',
  '[class*="slide"][class*="btn" i]',
  '[role="slider"]',
  '[aria-label*="滑"]',
  '[aria-label*="拖"]',
];
const HUMAN_SLIDER_TRACK_SELECTORS: string[] = [
  '.geetest_slider',
  '.geetest_slider_track',
  '[class*="slider" i]',
  '[class*="slide" i]',
  '[class*="track" i]',
  '[class*="captcha" i]',
  '[class*="verify" i]',
];

// Session lifecycle bounds (ms).
const OVERALL_TIMEOUT_MS: number = 4 * 60 * 1000;
const POLL_INTERVAL_MS = 2500 satisfies number;
const QR_REFRESH_MS: number = 90 * 1000;
const HUMAN_VERIFICATION_MANUAL_TIMEOUT_MS: number = 3 * 60 * 1000;
const ACCOUNT_LEASE_TTL_SECONDS: number = Number(process.env.ACCOUNT_LEASE_TTL_SEC || 120);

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
export function profilesBaseDir(config: AppConfig): string {
  return resolve(process.env.WEIBO_PROFILES_DIR || config.profilesRootDir);
}

export type OnAccountReady = (accountId: string) => void | Promise<void>;

interface DriveDeps {
  db: ChatDatabase;
  config: AppConfig;
  onReady: OnAccountReady;
}

type Rect = { x: number; y: number; width: number; height: number };
class HumanVerificationRequiredError extends Error {
  constructor(message = 'SMS send triggered Weibo human verification') {
    super(message);
    this.name = 'HumanVerificationRequiredError';
  }
}

/**
 * Atomically replace `finalDir` with `tempDir`, execute `commit`, and roll
 * back to the previous profile directory if either the rename or DB commit
 * throws. Reuses the account-profile tombstone mechanism so a crash or error
 * can never permanently destroy an existing account's browser profile.
 */
export async function installOnboardingProfileDirectory<T>(options: {
  tempDir: string;
  finalDir: string;
  profilesRootDir: string;
  commit: () => Promise<T>;
}): Promise<T> {
  const { tempDir, finalDir, profilesRootDir, commit }: typeof options = options;
  await discardStagedAccountProfiles(finalDir, profilesRootDir);
  const previousBackup: StagedProfileDirectory | undefined = existsSync(finalDir)
    ? await stageAccountProfileDirectory(finalDir, profilesRootDir)
    : undefined;
  let installed: boolean = false;
  try {
    await rename(tempDir, finalDir);
    installed = true;
    const result: Awaited<T> = await commit();
    if (previousBackup) {
      await discardStagedProfileDirectory(previousBackup).catch(() => undefined);
    }
    return result;
  } catch (error: unknown) {
    if (installed && existsSync(finalDir)) {
      await rm(finalDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (previousBackup) {
      await restoreStagedProfileDirectory(previousBackup).catch(() => undefined);
    }
    throw error;
  }
}

export async function acquireOnboardingProfileSwapLease(
  db: ChatDatabase,
  uid: string,
  sessionId: number,
): Promise<AccountLeaseHandle> {
  const existingAccount: Record<string, unknown> | undefined = await db.accounts.getAccount(uid);
  const leaseKey: string = String(existingAccount?.configId || uid);
  const owner: string = `${hostname()}#${process.pid}:onboarding:${sessionId}`;
  const acquired: boolean = await db.accounts.acquireAccountLease(leaseKey, owner, ACCOUNT_LEASE_TTL_SECONDS);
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
  const log: Logger = childLogger({ module: 'onboarding' });
  log.info('onboarding loop started');
  while (!shouldStop()) {
    try {
      // Reap sessions abandoned by a crashed collector or an idle operator.
      const maxAgeSeconds: number = Math.ceil(OVERALL_TIMEOUT_MS / 1000);
      await db.onboarding.expireStaleOlderThanSeconds(maxAgeSeconds).catch(() => 0);

      const session: OnboardingSession | undefined = await db.onboarding.claimNextPending();
      if (!session) {
        await sleepInterruptibly(2000, shouldStop);
        continue;
      }
      log.info({ id: session.id, mode: session.mode }, 'claimed onboarding session');
      await driveOnboarding({ db, config, onReady }, session, shouldStop, log).catch(async (err: unknown) => {
        const message: string = err instanceof Error ? err.message : String(err);
        const current: OnboardingSession | undefined = await db.onboarding
          .getSession(session.id)
          .catch(() => undefined);
        if (current?.status === 'canceled') {
          log.info({ id: session.id }, 'onboarding session canceled');
          return;
        }
        log.warn({ id: session.id, err: message }, 'onboarding session failed');
        await db.onboarding.update(session.id, { status: 'failed', error: message }).catch(() => undefined);
      });
    } catch (err: unknown) {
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
  const { db, config }: DriveDeps = deps;
  const base: string = profilesBaseDir(config);
  mkdirSync(base, { recursive: true });
  const tempDir: string = join(base, `onboard-${session.id}-${Date.now()}`);

  let context: BrowserContext | undefined;
  let profileSwapLease: AccountLeaseHandle | undefined;
  try {
    context = await launchWeiboContext(config, tempDir, log);
    const page: Page = context.pages()[0] || (await context.newPage());
    await page.goto(SIGNIN_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

    if (session.mode === 'qr') {
      await presentQrCode(db, session, page, log);
    } else {
      await driveSmsLogin(db, session, page, shouldStop, log);
    }

    // Poll for authoritative login on a separate page so the QR view is undisturbed.
    const verifyPage: Page = await context.newPage();
    const uid: string | undefined = await waitForAuthenticated(
      db,
      session,
      page,
      verifyPage,
      shouldStop,
      log,
    );
    if (!uid) throw new Error('login not completed before timeout');

    const primary: PrimaryInfoResult | undefined = await queryPrimaryInfo(verifyPage).catch(() => undefined);
    const profile:
      | {
          [key: string]: unknown;
          id?: number | string;
          screen_name?: string;
          name?: string;
          profileImageUrl?: string;
        }
      | undefined = primary?.profile;
    const cookies: Awaited<ReturnType<typeof context.cookies>> = await context.cookies();
    await context.close();
    context = undefined;

    // Move the freshly-authenticated profile to its permanent, uid-named home.
    const finalDir: string = join(base, uid);
    profileSwapLease = await acquireOnboardingProfileSwapLease(db, uid, session.id);
    // The lease is required even for a brand-new UID. Re-check ownership only
    // after acquiring it so two users completing onboarding for the same UID
    // cannot race the profile-directory swap.
    const existingAccount: Record<string, unknown> | undefined = await db.accounts.getAccount(uid);
    if (existingAccount && existingAccount.ownerUserId !== session.ownerUserId) {
      throw new Error('this Weibo account already belongs to another registered user');
    }
    await installOnboardingProfileDirectory({
      tempDir,
      finalDir,
      profilesRootDir: config.profilesRootDir,
      commit: async () => {
        const saved: boolean = await db.accounts.upsertAccount({
          accountId: uid,
          ownerUserId: session.ownerUserId,
          label: session.label || profile?.screen_name || profile?.name || uid,
          profileDir: finalDir,
          uid,
          screenName: profile?.screen_name || profile?.name,
          avatarUrl: profile?.profileImageUrl as string | undefined,
          enabled: true,
          rawJson: primary,
        });
        if (!saved) throw new Error('this Weibo account already belongs to another registered user');
        await db.accounts.updateAccountCookies(uid, cookies).catch(() => undefined);
      },
    });
    await db.onboarding.update(session.id, {
      status: 'success',
      accountId: uid,
      profileDir: finalDir,
      qrImage: null,
      verificationImage: null,
      verificationPrompt: null,
      verificationInput: null,
      verificationRequestedAt: null,
      error: null,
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

async function presentQrCode(
  db: ChatDatabase,
  session: OnboardingSession,
  page: Page,
  log: Logger,
): Promise<void> {
  await ensureQrLoginVisible(page);
  const img: Locator = page.locator(QR_SELECTOR).first();
  await img.waitFor({ state: 'visible', timeout: 20000 });
  await waitForQrPainted(img);
  const dataUrl: string = await captureQr(img);
  await db.onboarding.update(session.id, {
    status: 'awaiting_scan',
    qrImage: dataUrl,
    qrExpiresAt: Math.floor(Date.now() / 1000) + Math.ceil(QR_REFRESH_MS / 1000),
    verificationImage: null,
    verificationPrompt: null,
    verificationInput: null,
    verificationRequestedAt: null,
  });
  log.info({ id: session.id }, 'QR presented, awaiting scan');
}

async function ensureQrLoginVisible(page: Page): Promise<void> {
  const img: Locator = page.locator(QR_SELECTOR).first();
  if (await img.isVisible({ timeout: 1500 }).catch(() => false)) return;

  const candidates: Locator[] = [
    page.getByRole('button', { name: QR_LOGIN_RE }).first(),
    page.getByRole('link', { name: QR_LOGIN_RE }).first(),
    page.getByText(QR_LOGIN_RE).first(),
  ];
  for (const candidate of candidates) {
    if (await isUsable(candidate, 1200)) {
      await humanClick(candidate);
      if (await img.isVisible({ timeout: 3000 }).catch(() => false)) return;
    }
  }
}

/**
 * Poll until the remote QR bitmap has actually decoded to a real size — the
 * element becomes "visible" and `complete` well before the QR paints, so an
 * immediate screenshot yields a blank ~1px box. (String eval avoids esbuild's
 * __name injection in the page context.)
 */
async function waitForQrPainted(img: import('playwright').Locator): Promise<void> {
  for (let i: number = 0; i < 30; i += 1) {
    const w: unknown = await img.evaluate(`(el) => el.naturalWidth || 0`).catch(() => 0);
    if (typeof w === 'number' && w >= 100) return;
    await img.page().waitForTimeout(200);
  }
}

async function captureQr(img: import('playwright').Locator): Promise<string> {
  const buffer: Buffer<ArrayBufferLike> = await img.screenshot({ type: 'png' });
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
  let lastCodeRequestedAt: number | undefined = await requestSmsCodeWithVerification(
    db,
    session,
    page,
    shouldStop,
    log,
  );
  if (lastCodeRequestedAt == null) return;
  log.info({ id: session.id }, 'SMS code requested, awaiting relay');

  // Wait for the operator to relay the code via the viewer, then submit.
  const deadline: number = Date.now() + OVERALL_TIMEOUT_MS;
  while (Date.now() < deadline && !shouldStop()) {
    const fresh: OnboardingSession | undefined = await db.onboarding.getSession(session.id);
    if (!fresh || fresh.status === 'canceled') throw new Error('session canceled');
    if (fresh.smsResendRequestedAt && fresh.smsResendRequestedAt > lastCodeRequestedAt) {
      lastCodeRequestedAt = await requestSmsCodeWithVerification(db, session, page, shouldStop, log);
      if (lastCodeRequestedAt == null) return;
      log.info({ id: session.id }, 'SMS code resent, awaiting relay');
    }
    if (fresh.codeInput) {
      await fillFirstAvailable(page, CODE_INPUT_SELECTORS, fresh.codeInput, 'SMS code');
      await humanClick(page.getByText('登录/注册').first(), 8000).catch(() => undefined);
      await db.onboarding.update(session.id, { codeInput: null });
      return;
    }
    await sleepInterruptibly(POLL_INTERVAL_MS, shouldStop);
  }
  throw new Error('SMS code not relayed before timeout');
}

async function requestSmsCodeWithVerification(
  db: ChatDatabase,
  session: OnboardingSession,
  page: Page,
  shouldStop: () => boolean,
  log: Logger,
): Promise<number | undefined> {
  return requestSmsCode(db, session, page, shouldStop, log);
}

async function requestSmsCode(
  db: ChatDatabase,
  session: OnboardingSession,
  page: Page,
  shouldStop: () => boolean,
  log: Logger,
): Promise<number> {
  await clickSendCode(page);
  await waitForSmsSendOutcome(db, session, page, shouldStop, log);
  const now: number = Math.floor(Date.now() / 1000);
  await db.onboarding.update(session.id, {
    status: 'awaiting_code',
    codeRequestedAt: now,
    error: null,
    verificationImage: null,
    verificationPrompt: null,
    verificationInput: null,
    verificationRequestedAt: null,
  });
  return now;
}

async function fillFirstAvailable(
  page: Page,
  selectors: string[],
  value: string,
  fieldName: string,
): Promise<void> {
  for (const selector of selectors) {
    const input: Locator = page.locator(selector).first();
    if (await isUsable(input)) {
      await humanType(input, value);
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
      await humanClick(candidate);
      return;
    }
  }
  throw new Error('could not find Weibo SMS verification-code button');
}

async function isUsable(locator: Locator, timeout = 3000): Promise<boolean> {
  try {
    await locator.waitFor({ state: 'visible', timeout });
    return await locator.isEnabled({ timeout: 1000 }).catch(() => true);
  } catch {
    return false;
  }
}

async function humanType(locator: Locator, value: string): Promise<void> {
  await locator.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => undefined);
  await locator.click({ timeout: 5000 });
  await locator.fill('', { timeout: 5000 });
  await humanPause(locator.page(), 120, 360);
  await locator.pressSequentially(value, { delay: randomInt(65, 155), timeout: 10000 });
  await humanPause(locator.page(), 350, 900);
}

async function humanClick(locator: Locator, timeout = 5000): Promise<void> {
  await locator.scrollIntoViewIfNeeded({ timeout }).catch(() => undefined);
  const page: Page = locator.page();
  const box: { x: number; y: number; width: number; height: number } | null | undefined = await locator
    .boundingBox({ timeout: 1000 })
    .catch(() => undefined);
  if (box) {
    await page.mouse
      .move(
        box.x + box.width * (0.35 + Math.random() * 0.3),
        box.y + box.height * (0.35 + Math.random() * 0.3),
        { steps: randomInt(6, 14) },
      )
      .catch(() => undefined);
  }
  await humanPause(page, 180, 650);
  await locator.click({ timeout });
  await humanPause(page, 500, 1100);
}

async function humanPause(page: Page, minMs: number, maxMs: number): Promise<void> {
  await page.waitForTimeout(randomInt(minMs, maxMs));
}

function randomInt(min: number, max: number): number {
  return Math.floor(min + Math.random() * (max - min + 1));
}

async function waitForSmsSendOutcome(
  db: ChatDatabase,
  session: OnboardingSession,
  page: Page,
  shouldStop: () => boolean,
  log: Logger,
): Promise<void> {
  const deadline: number = Date.now() + 6000;
  let attemptedHumanVerification: boolean = false;
  while (Date.now() < deadline) {
    if (await hasHumanVerification(page)) {
      if (!attemptedHumanVerification) {
        attemptedHumanVerification = true;
        if (await solveSliderVerification(page)) {
          await page.waitForTimeout(1200);
          continue;
        }
      }
      if (await runManualVerification(db, session, page, shouldStop, log)) return;
      throw new HumanVerificationRequiredError('manual Weibo verification was not completed before timeout');
    }
    await page.waitForTimeout(500);
  }
  if (await hasHumanVerification(page)) {
    if (!attemptedHumanVerification && (await solveSliderVerification(page))) {
      await page.waitForTimeout(1200);
      if (!(await hasHumanVerification(page))) return;
    }
    if (await runManualVerification(db, session, page, shouldStop, log)) return;
    throw new HumanVerificationRequiredError('manual Weibo verification was not completed before timeout');
  }
}

async function hasHumanVerification(page: Page): Promise<boolean> {
  for (const selector of HUMAN_VERIFICATION_SELECTORS) {
    if (
      await page
        .locator(selector)
        .first()
        .isVisible({ timeout: 250 })
        .catch(() => false)
    )
      return true;
  }
  const bodyText: string = await page
    .locator('body')
    .innerText({ timeout: 1000 })
    .catch(() => '');
  return HUMAN_VERIFICATION_TEXT_RE.test(bodyText);
}

async function solveSliderVerification(page: Page): Promise<boolean> {
  // Some providers first show a "click to verify" button, then reveal the
  // draggable slider. We only auto-handle real sliders. Image-pick / click-word
  // / puzzle challenges fall through to the manual frontend relay.
  for (const candidate of [
    page.getByRole('button', { name: HUMAN_VERIFY_START_RE }).first(),
    page.getByText(HUMAN_VERIFY_START_RE).first(),
  ]) {
    if (await isUsable(candidate, 1000)) {
      await humanClick(candidate, 4000).catch(() => undefined);
      await page.waitForTimeout(800);
      if (!(await hasHumanVerification(page))) return true;
      break;
    }
  }

  for (let attempt: number = 0; attempt < 3; attempt += 1) {
    const handle: Locator | undefined = await firstVisibleLocator(page, HUMAN_SLIDER_HANDLE_SELECTORS, 900);
    if (!handle) break;
    const dragged: boolean = await dragSliderHumanLike(page, handle, attempt);
    if (!dragged) break;
    await page.waitForTimeout(1600 + attempt * 700);
    if (!(await hasHumanVerification(page))) return true;
  }

  return false;
}

async function runManualVerification(
  db: ChatDatabase,
  session: OnboardingSession,
  page: Page,
  shouldStop: () => boolean,
  log: Logger,
): Promise<boolean> {
  const deadline: number = Date.now() + HUMAN_VERIFICATION_MANUAL_TIMEOUT_MS;
  let lastSnapshotAt: number = 0;

  log.info({ id: session.id }, 'Weibo verification requires operator input');
  while (Date.now() < deadline && !shouldStop()) {
    if (!(await hasHumanVerification(page))) {
      await clearManualVerification(db, session.id);
      return true;
    }

    const fresh: OnboardingSession | undefined = await db.onboarding.getSession(session.id);
    if (!fresh || fresh.status === 'canceled') throw new Error('session canceled');

    if (fresh.verificationInput) {
      const action: VerificationAction | undefined = parseVerificationActionJson(fresh.verificationInput);
      await db.onboarding.update(session.id, { verificationInput: null }).catch(() => undefined);
      if (action?.type === 'refresh') {
        lastSnapshotAt = 0;
      } else if (action) {
        await applyVerificationAction(page, action);
        await page.waitForTimeout(1400);
        if (!(await hasHumanVerification(page))) {
          await clearManualVerification(db, session.id);
          return true;
        }
        lastSnapshotAt = 0;
      }
    }

    if (Date.now() - lastSnapshotAt > 1000) {
      lastSnapshotAt = Date.now();
      await publishManualVerificationSnapshot(db, session.id, page).catch((err: unknown) => {
        log.warn(
          { id: session.id, err: err instanceof Error ? err.message : String(err) },
          'verification screenshot capture failed',
        );
      });
    }

    await sleepInterruptibly(700, shouldStop);
  }

  return false;
}

async function clearManualVerification(db: ChatDatabase, sessionId: number): Promise<void> {
  await db.onboarding
    .update(sessionId, {
      verificationImage: null,
      verificationPrompt: null,
      verificationInput: null,
      verificationRequestedAt: null,
      error: null,
    })
    .catch(() => undefined);
}

async function publishManualVerificationSnapshot(
  db: ChatDatabase,
  sessionId: number,
  page: Page,
): Promise<void> {
  const buffer: Buffer<ArrayBufferLike> = await page.screenshot({ type: 'png' });
  const now: number = Math.floor(Date.now() / 1000);
  await db.onboarding.update(sessionId, {
    status: 'awaiting_verification',
    verificationImage: `data:image/png;base64,${buffer.toString('base64')}`,
    verificationPrompt: '微博要求人机验证：如果是选字/点图/拼图，请直接在下图上点击或拖动完成验证。',
    verificationRequestedAt: now,
    error: null,
  });
}

async function applyVerificationAction(page: Page, action: VerificationAction): Promise<void> {
  const size: Awaited<ReturnType<typeof viewportSize>> = await viewportSize(page);
  if (action.type === 'click') {
    const x: number = action.xRatio * size.width;
    const y: number = action.yRatio * size.height;
    await page.mouse.move(x + randomInt(-1, 1), y + randomInt(-1, 1), { steps: randomInt(4, 9) });
    await page.waitForTimeout(randomInt(80, 220));
    await page.mouse.click(x, y, { delay: randomInt(50, 160) });
    return;
  }
  if (action.type === 'drag') {
    const points: { x: number; y: number }[] = action.points.map((point) => ({
      x: point.xRatio * size.width,
      y: point.yRatio * size.height,
    }));
    await page.mouse.move(points[0].x, points[0].y, { steps: randomInt(3, 7) });
    await page.waitForTimeout(randomInt(80, 180));
    await page.mouse.down();
    for (const point of points.slice(1)) {
      await page.mouse.move(point.x + randomInt(-1, 1), point.y + randomInt(-1, 1));
      await page.waitForTimeout(randomInt(6, 22));
    }
    await page.waitForTimeout(randomInt(120, 320));
    await page.mouse.up();
  }
}

async function viewportSize(page: Page): Promise<{ width: number; height: number }> {
  return page.evaluate(() => ({
    width: window.innerWidth || document.documentElement.clientWidth || 1280,
    height: window.innerHeight || document.documentElement.clientHeight || 720,
  }));
}

async function firstVisibleLocator(
  page: Page,
  selectors: string[],
  timeout = 500,
): Promise<Locator | undefined> {
  for (const selector of selectors) {
    const locator: Locator = page.locator(selector).first();
    if (await locator.isVisible({ timeout }).catch(() => false)) return locator;
  }
  return undefined;
}

async function dragSliderHumanLike(page: Page, handle: Locator, attempt: number): Promise<boolean> {
  await handle.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => undefined);
  const handleBox: { x: number; y: number; width: number; height: number } | null | undefined = await handle
    .boundingBox({ timeout: 1500 })
    .catch(() => undefined);
  if (!handleBox) return false;

  const trackBox: Rect | undefined = await bestSliderTrackBox(page, handleBox);
  const startX: number = handleBox.x + handleBox.width / 2;
  const startY: number = handleBox.y + handleBox.height / 2;
  const trackRight: number = trackBox
    ? trackBox.x + trackBox.width - Math.max(6, handleBox.width * 0.25)
    : startX + 240;
  const attemptBias: 0 | 8 | -10 = attempt === 0 ? 0 : attempt === 1 ? -10 : 8;
  const endX: number = Math.max(startX + 140, Math.min(trackRight + attemptBias, startX + 330));
  const endY: number = startY + randomInt(-2, 3);

  await dragMousePath(page, startX, startY, endX, endY, {
    overshoot: attempt === 1 ? 7 : attempt === 2 ? 12 : 3,
    steps: randomInt(24, 38),
  });
  return true;
}

async function bestSliderTrackBox(page: Page, handleBox: Rect): Promise<Rect | undefined> {
  let best: Rect | undefined;
  for (const selector of HUMAN_SLIDER_TRACK_SELECTORS) {
    const locators: never[] | Locator[] = await page
      .locator(selector)
      .all()
      .catch(() => []);
    for (const locator of locators.slice(0, 12)) {
      if (!(await locator.isVisible({ timeout: 100 }).catch(() => false))) continue;
      const box: { x: number; y: number; width: number; height: number } | null | undefined = await locator
        .boundingBox({ timeout: 200 })
        .catch(() => undefined);
      if (!box) continue;
      const verticallyAligned: boolean =
        handleBox.y + handleBox.height / 2 >= box.y - 8 &&
        handleBox.y + handleBox.height / 2 <= box.y + box.height + 8;
      if (!verticallyAligned) continue;
      if (box.width <= handleBox.width * 1.5) continue;
      if (!best || box.width > best.width) best = box;
    }
  }
  return best;
}

async function dragMousePath(
  page: Page,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  options: { overshoot: number; steps: number },
): Promise<void> {
  await page.mouse.move(startX, startY, { steps: randomInt(5, 10) });
  await page.waitForTimeout(randomInt(180, 420));
  await page.mouse.down();

  const totalX: number = endX - startX + options.overshoot;
  const totalY: number = endY - startY;
  let lastX: number = startX;
  let lastY: number = startY;
  for (let i: number = 1; i <= options.steps; i += 1) {
    const t: number = i / options.steps;
    const ease: number = easeOutCubic(t);
    const jitterY: number = Math.sin(t * Math.PI * randomInt(2, 4)) * randomInt(0, 2);
    const x: number = startX + totalX * ease + randomInt(-1, 2);
    const y: number = startY + totalY * ease + jitterY + randomInt(-1, 1);
    await page.mouse.move(x, y);
    lastX = x;
    lastY = y;
    await page.waitForTimeout(randomInt(7, 24));
  }

  if (options.overshoot > 0) {
    await page.waitForTimeout(randomInt(80, 180));
    await page.mouse.move(endX + randomInt(-2, 2), endY + randomInt(-1, 1), { steps: randomInt(3, 6) });
  } else {
    await page.mouse.move(lastX, lastY, { steps: 1 });
  }

  await page.waitForTimeout(randomInt(220, 520));
  await page.mouse.up();
}

function easeOutCubic(t: number): number {
  return 1 - (1 - t) ** 3;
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
  const deadline: number = Date.now() + OVERALL_TIMEOUT_MS;
  let nextQrRefreshAt: number = Date.now() + QR_REFRESH_MS;

  while (Date.now() < deadline && !shouldStop()) {
    const fresh: OnboardingSession | undefined = await db.onboarding.getSession(session.id);
    if (!fresh || fresh.status === 'canceled') return undefined;

    try {
      await verifyPage.goto('https://api.weibo.com/chat', { waitUntil: 'domcontentloaded', timeout: 15000 });
      const primary: Awaited<ReturnType<typeof queryPrimaryInfo>> = await queryPrimaryInfo(verifyPage);
      const id: string | number | undefined = primary?.profile?.id;
      if (id != null) return String(id);
    } catch {
      // not logged in yet
    }

    if (fresh.status === 'awaiting_scan' && Date.now() >= nextQrRefreshAt) {
      nextQrRefreshAt = Date.now() + QR_REFRESH_MS;
      const img: Locator = loginPage.locator(QR_SELECTOR).first();
      if (await img.isVisible().catch(() => false)) {
        await db.onboarding
          .update(session.id, {
            qrImage: await captureQr(img),
            qrExpiresAt: Math.floor(Date.now() / 1000) + Math.ceil(QR_REFRESH_MS / 1000),
          })
          .catch(() => undefined);
        log.info({ id: session.id }, 'refreshed QR image');
      }
    }

    await sleepInterruptibly(POLL_INTERVAL_MS, shouldStop);
  }
  return undefined;
}
