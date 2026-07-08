import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chromium, type BrowserContext } from 'playwright';
import type { AppConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { rootLogger } from '../logger.js';

const SYSTEM_CHROME_CANDIDATES = [
  process.env.WEIBO_CHROME_EXECUTABLE,
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/opt/google/chrome/google-chrome',
].filter((value): value is string => !!value);

const DEFAULT_CHROMIUM_ARGS = [
  '--start-maximized',
  '--window-size=1366,768',
  '--disable-dev-shm-usage',
  '--disable-blink-features=AutomationControlled',
  '--disable-infobars',
  '--no-first-run',
  '--no-default-browser-check',
  '--lang=zh-CN',
];

const STEALTH_INIT_SCRIPT = `
(() => {
  try {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  } catch {}
  try {
    Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh', 'en-US', 'en'] });
  } catch {}
})();
`;

function preferredChromeExecutable(config: AppConfig): string | undefined {
  if (config.executablePath) return config.executablePath;
  return SYSTEM_CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
}

function chromeVersion(executablePath?: string): string | undefined {
  const candidates = [executablePath, chromium.executablePath()].filter((value): value is string => !!value);
  for (const candidate of candidates) {
    try {
      const output = execFileSync(candidate, ['--version'], { encoding: 'utf8', timeout: 2000 }).trim();
      const match = output.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
      if (match) return match[0];
    } catch {
      // Try the next executable.
    }
  }
  return undefined;
}

function defaultUserAgent(executablePath?: string): string {
  if (process.env.WEIBO_BROWSER_USER_AGENT) return process.env.WEIBO_BROWSER_USER_AGENT;
  const version = chromeVersion(executablePath);
  const major = version?.split('.')[0] || '120';
  // Modern desktop Chrome applies UA reduction; only the major version is
  // exposed in the legacy UA string. Keep this aligned with the actual binary
  // instead of hard-coding a stale Chrome version.
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export async function launchWeiboContext(config: AppConfig, profileDir = config.profileDir, log: Logger = rootLogger): Promise<BrowserContext> {
  const executablePath = preferredChromeExecutable(config);
  const args = Array.from(new Set([...DEFAULT_CHROMIUM_ARGS, ...config.chromiumArgs]));
  const userAgent = defaultUserAgent(executablePath);
  log.info({ profileDir, headless: config.headless, executablePath, userAgent }, 'launching chromium');
  try {
    const ctx = await chromium.launchPersistentContext(profileDir, {
      headless: config.headless,
      executablePath,
      viewport: config.headless ? { width: 1366, height: 768 } : null,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      userAgent,
      args,
    });
    await ctx.addInitScript({ content: STEALTH_INIT_SCRIPT });
    log.info('chromium launched');
    return ctx;
  } catch (err) {
    log.error({ err }, 'chromium launch failed');
    throw err;
  }
}
