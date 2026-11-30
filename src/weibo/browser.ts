import { execFileSync } from 'node:child_process';
import { existsSync, type Stats } from 'node:fs';
import { lstat, readFile, readlink, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { chromium, type BrowserContext } from 'playwright';
import type { AppConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { rootLogger } from '../logger.js';

const SYSTEM_CHROME_CANDIDATES: string[] = [
  process.env.WEIBO_CHROME_EXECUTABLE,
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/opt/google/chrome/google-chrome',
].filter((value): value is string => !!value);

const DEFAULT_CHROMIUM_ARGS: string[] = [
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
` satisfies string;

// tsx/esbuild transpiles this project with `keepNames`, which rewrites every
// named/assigned function to `__name(fn, 'name')` so `Function.prototype.name`
// survives. `__name` is a module-local helper. When we hand a function to
// `page.evaluate()`, Playwright serializes it with `Function.prototype.toString`
// and re-parses it inside the page realm, where that helper does not exist —
// throwing `ReferenceError: __name is not defined`. Defining a no-op `__name`
// on the page's global via an init script lets any evaluated function that
// references the injected helper resolve cleanly.
const ESBUILD_HELPER_SHIM = `
(() => {
  if (typeof globalThis.__name === 'undefined') {
    try {
      Object.defineProperty(globalThis, '__name', {
        value: (target) => target,
        configurable: true,
        writable: true,
      });
    } catch {
      globalThis.__name = (target) => target;
    }
  }
})();
` satisfies string;

const CHROME_SINGLETON_FILES: string[] = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];
const PROFILE_LOCK_RE: RegExp =
  /profile appears to be in use|Chrome has locked the profile|process_singleton/i;

interface ChromeSingletonOwner {
  host: string;
  pid: number;
  raw: string;
}

interface ChromeProfileLockRecoveryOptions {
  /**
   * Only account-lease owners should enable this. Without the lease, a live
   * same-profile process may be a legitimate collector or manual tool.
   */
  terminateLiveOwner?: boolean;
}

interface LaunchWeiboContextOptions {
  /** Reap a live same-host Chrome owner if it holds this exact profile. */
  terminateProfileLockOwner?: boolean;
}

function preferredChromeExecutable(config: AppConfig): string | undefined {
  if (config.executablePath) return config.executablePath;
  return SYSTEM_CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
}

function chromeVersion(executablePath?: string): string | undefined {
  const candidates: string[] = [executablePath, chromium.executablePath()].filter(
    (value): value is string => !!value,
  );
  for (const candidate of candidates) {
    try {
      const output: string = execFileSync(candidate, ['--version'], {
        encoding: 'utf8',
        timeout: 2000,
      }).trim();
      const match: RegExpMatchArray | null = output.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
      if (match) return match[0];
    } catch {
      // Try the next executable.
    }
  }
  return undefined;
}

const cachedUserAgents = new Map<string, string>();

export function defaultWeiboUserAgent(executablePath?: string): string {
  if (process.env.WEIBO_BROWSER_USER_AGENT) return process.env.WEIBO_BROWSER_USER_AGENT;
  const resolvedExecutable: string | undefined =
    executablePath ?? SYSTEM_CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
  const cacheKey: string = resolvedExecutable ?? '';
  const cached: string | undefined = cachedUserAgents.get(cacheKey);
  if (cached) return cached;
  const version: string | undefined = chromeVersion(resolvedExecutable);
  const major: string = version?.split('.')[0] || '120';
  // Modern desktop Chrome applies UA reduction; only the major version is
  // exposed in the legacy UA string. Keep this aligned with the actual binary
  // instead of hard-coding a stale Chrome version.
  const ua: string = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  cachedUserAgents.set(cacheKey, ua);
  return ua;
}

export function parseChromeSingletonOwner(rawTarget: string): ChromeSingletonOwner | undefined {
  const raw: string = basename(rawTarget.trim());
  const match: RegExpMatchArray | null = raw.match(/^(.+)-(\d+)$/);
  if (!match) return undefined;
  const pid: number = Number(match[2]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  return { host: match[1], pid, raw };
}

export function isChromeProfileLockedError(error: unknown): boolean {
  const message: string = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  return PROFILE_LOCK_RE.test(message);
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readProcessCommandLine(pid: number): Promise<string[]> {
  const raw: string = await readFile(`/proc/${pid}/cmdline`, 'utf8');
  return raw.split('\0').filter(Boolean);
}

function commandLineUsesProfileDir(args: string[], profileDir: string): boolean {
  const expected: Set<string> = new Set([profileDir, resolve(profileDir)]);
  for (let index: number = 0; index < args.length; index += 1) {
    const arg: string = args[index];
    if (arg.startsWith('--user-data-dir=')) {
      const value: string = arg.slice('--user-data-dir='.length);
      if (expected.has(value) || expected.has(resolve(value))) return true;
    }
    if (arg === '--user-data-dir') {
      const value: string = args[index + 1];
      if (value && (expected.has(value) || expected.has(resolve(value)))) return true;
    }
  }
  return false;
}

async function liveLocalProcessHoldsProfile(pid: number, profileDir: string): Promise<boolean> {
  if (!processExists(pid)) return false;
  try {
    const args: string[] = await readProcessCommandLine(pid);
    return commandLineUsesProfileDir(args, profileDir);
  } catch {
    // The PID is live but its command line is unreadable (e.g. permissions or a
    // race). Err on the side of caution and treat it as a potential holder so we
    // do not delete a lock that might still be in use.
    return true;
  }
}

async function removeChromeSingletonFiles(profileDir: string): Promise<void> {
  await Promise.all(
    CHROME_SINGLETON_FILES.map((name) =>
      rm(join(profileDir, name), { force: true, recursive: false }).catch(() => undefined),
    ),
  );
}

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline: number = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processExists(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !processExists(pid);
}

export async function recoverChromeProfileLock(
  profileDir: string,
  log: Logger = rootLogger,
  options: ChromeProfileLockRecoveryOptions = {},
): Promise<'none' | 'removed-stale-lock' | 'terminated-owner' | 'skipped'> {
  const lockPath: string = join(profileDir, 'SingletonLock');
  let lockTarget: string;
  try {
    const stat: Stats = await lstat(lockPath);
    if (!stat.isSymbolicLink()) return 'skipped';
    lockTarget = await readlink(lockPath);
  } catch {
    return 'none';
  }

  const owner: ChromeSingletonOwner | undefined = parseChromeSingletonOwner(lockTarget);
  if (!owner) {
    log.warn(
      { profileDir, lockTarget },
      'chromium profile lock has unrecognized owner format; not recovering',
    );
    return 'skipped';
  }

  const currentHost: string = hostname();
  if (owner.host !== currentHost) {
    // Chrome records the SingletonLock as `${hostname}-${pid}`. Container
    // runtimes assign a fresh hostname on every recreate, so a lock left behind
    // by a previous incarnation looks like it belongs to "another computer" even
    // though the profile dir lives on our own local filesystem. The process on
    // that vanished host is gone, so the lock is stale — unless a live *local*
    // process is somehow still holding this exact profile (e.g. PID reuse), in
    // which case we leave it alone. We never kill a cross-host owner; killing is
    // reserved for the same-host, account-lease path below.
    if (await liveLocalProcessHoldsProfile(owner.pid, profileDir)) {
      log.warn(
        { profileDir, lockOwner: owner.raw, currentHost },
        'chromium profile lock records a different host but a live local process holds this profile; not recovering',
      );
      return 'skipped';
    }
    await removeChromeSingletonFiles(profileDir);
    log.warn(
      { profileDir, lockOwner: owner.raw, currentHost },
      'removed stale chromium profile lock left by a previous host/container incarnation',
    );
    return 'removed-stale-lock';
  }

  if (!processExists(owner.pid)) {
    await removeChromeSingletonFiles(profileDir);
    log.warn({ profileDir, pid: owner.pid }, 'removed stale chromium profile lock');
    return 'removed-stale-lock';
  }

  if (!options.terminateLiveOwner) {
    log.warn(
      { profileDir, pid: owner.pid },
      'chromium profile owner is live; not recovering without account-lease ownership',
    );
    return 'skipped';
  }

  let args: string[];
  try {
    args = await readProcessCommandLine(owner.pid);
  } catch (error: unknown) {
    log.warn(
      { profileDir, pid: owner.pid, err: error instanceof Error ? error.message : String(error) },
      'chromium profile owner is live but unreadable; not recovering',
    );
    return 'skipped';
  }

  if (!commandLineUsesProfileDir(args, profileDir)) {
    log.warn(
      { profileDir, pid: owner.pid },
      'chromium profile owner command line does not match profile dir; not recovering',
    );
    return 'skipped';
  }

  log.warn(
    { profileDir, pid: owner.pid },
    'terminating existing chromium process that owns this profile lock',
  );
  try {
    process.kill(owner.pid, 'SIGTERM');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  if (!(await waitForProcessExit(owner.pid, 5000))) {
    log.warn(
      { profileDir, pid: owner.pid },
      'chromium profile owner did not exit after SIGTERM; sending SIGKILL',
    );
    try {
      process.kill(owner.pid, 'SIGKILL');
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    await waitForProcessExit(owner.pid, 2000);
  }
  await removeChromeSingletonFiles(profileDir);
  return 'terminated-owner';
}

async function launchPersistentWeiboContext(
  profileDir: string,
  config: AppConfig,
  executablePath: string | undefined,
  userAgent: string,
  args: string[],
): Promise<BrowserContext> {
  return chromium.launchPersistentContext(profileDir, {
    headless: config.headless,
    executablePath,
    viewport: config.headless ? { width: 1366, height: 768 } : null,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    userAgent,
    args,
  });
}

async function applyWeiboInitScripts(ctx: BrowserContext): Promise<void> {
  // Order matters: the esbuild helper shim must be in place before any evaluated
  // code that references `__name` runs.
  await ctx.addInitScript({ content: ESBUILD_HELPER_SHIM });
  await ctx.addInitScript({ content: STEALTH_INIT_SCRIPT });
}

export async function launchWeiboContext(
  config: AppConfig,
  profileDir = config.profileDir,
  log: Logger = rootLogger,
  options: LaunchWeiboContextOptions = {},
): Promise<BrowserContext> {
  const executablePath: string | undefined = preferredChromeExecutable(config);
  const args: string[] = Array.from(new Set([...DEFAULT_CHROMIUM_ARGS, ...config.chromiumArgs]));
  const userAgent: string = defaultWeiboUserAgent(executablePath);
  const recoveryOptions: { terminateLiveOwner: boolean } = {
    terminateLiveOwner: options.terminateProfileLockOwner === true,
  };
  log.info({ profileDir, headless: config.headless, executablePath, userAgent }, 'launching chromium');
  try {
    await recoverChromeProfileLock(profileDir, log, recoveryOptions);
    const ctx: BrowserContext = await launchPersistentWeiboContext(
      profileDir,
      config,
      executablePath,
      userAgent,
      args,
    );
    await applyWeiboInitScripts(ctx);
    log.info('chromium launched');
    return ctx;
  } catch (err: unknown) {
    if (isChromeProfileLockedError(err)) {
      const recovery: 'skipped' | 'none' | 'removed-stale-lock' | 'terminated-owner' =
        await recoverChromeProfileLock(profileDir, log, recoveryOptions);
      if (recovery !== 'none' && recovery !== 'skipped') {
        log.warn({ profileDir, recovery }, 'retrying chromium launch after profile lock recovery');
        try {
          const ctx: BrowserContext = await launchPersistentWeiboContext(
            profileDir,
            config,
            executablePath,
            userAgent,
            args,
          );
          await applyWeiboInitScripts(ctx);
          log.info('chromium launched');
          return ctx;
        } catch (retryErr: unknown) {
          log.error({ err: retryErr }, 'chromium launch failed after profile lock recovery');
          throw retryErr;
        }
      }
    }
    log.error({ err }, 'chromium launch failed');
    throw err;
  }
}
