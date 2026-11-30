import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page, Response, WebSocket, Locator } from 'playwright';
import { launchWeiboContext } from '../weibo/browser.js';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger, type Logger } from '../logger.js';

const log: Logger = rootLogger.child({ module: 'research' });

interface CaptureEvent {
  at: string;
  kind: 'request' | 'response' | 'websocket' | 'ws-frame';
  method?: string;
  url?: string;
  status?: number;
  requestPostData?: string | null;
  responseJson?: unknown;
  responseText?: string;
  wsDirection?: 'sent' | 'received';
  wsPayload?: string;
}

const staticExtensions: RegExp = /\.(?:js|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|map)(?:[?#].*)?$/i;
const interestingUrl: RegExp = /(chat|message|msg|im|direct|api|ajax|group|conversation|weibo\.com|sina)/i;

function now(): string {
  return new Date().toISOString();
}

function safeText(text: string, max = 20_000): string {
  return text.length > max ? `${text.slice(0, max)}...<truncated ${text.length - max}>` : text;
}

function shouldCaptureUrl(url: string): boolean {
  return interestingUrl.test(url) && !staticExtensions.test(url);
}

async function responsePayload(
  response: Response,
): Promise<Pick<CaptureEvent, 'responseJson' | 'responseText'>> {
  const contentType: string = response.headers()['content-type'] || '';

  try {
    if (contentType.includes('json') || /(?:^|[?&])(?:callback|__rnd|_)=/.test(response.url())) {
      const text: string = await response.text();
      const trimmed: string = text.trim();
      const jsonText: string =
        trimmed.startsWith('{') || trimmed.startsWith('[')
          ? trimmed
          : trimmed.replace(/^[^(]*\(/, '').replace(/\);\s*$/, '');
      try {
        return { responseJson: JSON.parse(jsonText) };
      } catch {
        return { responseText: safeText(text) };
      }
    }

    if (contentType.includes('text') || contentType.includes('javascript')) {
      return { responseText: safeText(await response.text(), 4000) };
    }
  } catch {
    return {};
  }

  return {};
}

function attachCapture(page: Page, events: CaptureEvent[]): void {
  page.on('request', (request) => {
    const url: string = request.url();
    if (!shouldCaptureUrl(url)) return;

    events.push({
      at: now(),
      kind: 'request',
      method: request.method(),
      url,
      requestPostData: request.postData(),
    });
  });

  page.on('response', async (response) => {
    const url: string = response.url();
    if (!shouldCaptureUrl(url)) return;

    events.push({
      at: now(),
      kind: 'response',
      method: response.request().method(),
      url,
      status: response.status(),
      ...(await responsePayload(response)),
    });
  });

  page.on('websocket', (ws: WebSocket) => {
    events.push({ at: now(), kind: 'websocket', url: ws.url() });
    ws.on('framesent', (frame) => {
      events.push({
        at: now(),
        kind: 'ws-frame',
        url: ws.url(),
        wsDirection: 'sent',
        wsPayload: safeText(String(frame.payload)),
      });
    });
    ws.on('framereceived', (frame) => {
      events.push({
        at: now(),
        kind: 'ws-frame',
        url: ws.url(),
        wsDirection: 'received',
        wsPayload: safeText(String(frame.payload)),
      });
    });
  });
}

async function waitForLogin(page: Page): Promise<void> {
  for (let i: number = 0; i < 120; i += 1) {
    const text: string = await page
      .locator('body')
      .innerText({ timeout: 2000 })
      .catch(() => '');
    if (!/登录|手机号|二维码|验证码/.test(text) || /聊天|消息|群|联系人/.test(text)) return;
    log.info('waiting for login in the browser window');
    await page.waitForTimeout(3000);
  }
}

async function clickTargetGroup(page: Page, groupName: string): Promise<boolean> {
  const exact: Locator = page.getByText(groupName, { exact: true }).first();
  if (await exact.count()) {
    await exact.click({ timeout: 5000 }).catch(() => undefined);
    return true;
  }

  const fuzzy: Locator = page.getByText(groupName).first();
  if (await fuzzy.count()) {
    await fuzzy.click({ timeout: 5000 }).catch(() => undefined);
    return true;
  }

  const searchBox: Locator = page.locator('input, textarea').filter({ hasText: '' }).first();
  if (await searchBox.count()) {
    await searchBox.fill(groupName).catch(() => undefined);
    await page.waitForTimeout(2000);
    const result: Locator = page.getByText(groupName).first();
    if (await result.count()) {
      await result.click({ timeout: 5000 }).catch(() => undefined);
      return true;
    }
  }

  return false;
}

async function main(): Promise<void> {
  const config: ReturnType<typeof loadConfig> = loadConfig();
  mkdirSync(config.captureDir, { recursive: true });
  const db: ChatDatabase = await ChatDatabase.open(config.databaseUrl);
  const accounts: Awaited<ReturnType<typeof db.accounts.listAccounts>> = await db.accounts.listAccounts();
  const account: (typeof accounts)[number] = accounts[0];
  if (!account) throw new Error('No accounts in database. Add an account from the admin UI first.');
  const accountId: string = String(account.accountId);
  const trackedGroups: Awaited<ReturnType<typeof db.groups.trackedGroups>> =
    await db.groups.trackedGroups(accountId);

  const events: CaptureEvent[] = [];
  const context: Awaited<ReturnType<typeof launchWeiboContext>> = await launchWeiboContext(
    config,
    String(account.profileDir || config.profileDir),
  );
  const page: Page = context.pages()[0] || (await context.newPage());
  attachCapture(page, events);

  await page.goto(config.chatUrl, { waitUntil: 'domcontentloaded' });
  await waitForLogin(page);
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
  await page.waitForTimeout(5000);

  for (const group of trackedGroups) {
    const selected: boolean = await clickTargetGroup(page, group.name);
    log.info({ groupName: group.name, selected }, selected ? 'selected group' : 'could not find group');
    await page.waitForTimeout(10_000);
  }

  const bodyText: string = await page
    .locator('body')
    .innerText({ timeout: 5000 })
    .catch(() => '');
  const title: string = await page.title().catch(() => '');
  const capturePath: string = join(config.captureDir, `weibo-chat-${Date.now()}.json`);
  writeFileSync(
    capturePath,
    JSON.stringify({ title, url: page.url(), bodyText: safeText(bodyText), events }, null, 2),
  );
  log.info({ capturePath }, 'wrote capture');
  log.info('browser remains open, press Ctrl+C to stop');

  process.on('SIGINT', async () => {
    const finalPath: string = join(config.captureDir, `weibo-chat-final-${Date.now()}.json`);
    writeFileSync(
      finalPath,
      JSON.stringify({ title: await page.title().catch(() => ''), url: page.url(), events }, null, 2),
    );
    await context.close();
    await db.close();
    process.exit(0);
  });

  await new Promise(() => {});
}

main().catch((error: unknown) => {
  log.fatal({ err: error instanceof Error ? error.message : String(error) }, 'research crashed');
  process.exit(1);
});
