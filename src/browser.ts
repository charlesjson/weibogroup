import { chromium, type BrowserContext } from 'playwright';
import type { AppConfig } from './config.js';

export async function launchWeiboContext(config: AppConfig, profileDir = config.profileDir): Promise<BrowserContext> {
  const args = ['--start-maximized', '--disable-dev-shm-usage', ...config.chromiumArgs];

  return chromium.launchPersistentContext(profileDir, {
    headless: config.headless,
    executablePath: config.executablePath,
    viewport: null,
    args,
  });
}
