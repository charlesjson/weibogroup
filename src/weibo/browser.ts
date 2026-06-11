import { chromium, type BrowserContext } from 'playwright';
import type { AppConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { rootLogger } from '../logger.js';

export async function launchWeiboContext(config: AppConfig, profileDir = config.profileDir, log: Logger = rootLogger): Promise<BrowserContext> {
  const args = ['--start-maximized', '--disable-dev-shm-usage', ...config.chromiumArgs];
  log.info({ profileDir, headless: config.headless }, 'launching chromium');
  try {
    const ctx = await chromium.launchPersistentContext(profileDir, {
      headless: config.headless,
      executablePath: config.executablePath,
      viewport: null,
      args,
    });
    log.info('chromium launched');
    return ctx;
  } catch (err) {
    log.error({ err }, 'chromium launch failed');
    throw err;
  }
}
