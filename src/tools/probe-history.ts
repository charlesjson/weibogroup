import type { Page } from 'playwright';
import { launchWeiboContext } from '../weibo/browser.js';
import { loadConfig } from '../config.js';
import { rootLogger, type Logger } from '../logger.js';
import { queryGroupMessages } from '../weibo/api.js';
import { gotoWithRetry } from '../utils/navigation.js';

const log: Logger = rootLogger.child({ module: 'probe-history' });

async function main() {
  const config = loadConfig();
  const group = config.targetGroups[0];
  if (!group.id) throw new Error(`Missing id for group ${group.name}`);

  const context = await launchWeiboContext({ ...config, headless: true });
  try {
    const page = context.pages()[0] || await context.newPage();
    const origin = new URL(config.chatUrl).origin;
    await gotoWithRetry(page, `${origin}/robots.txt`, 6, 'probe-history');
    await page.waitForTimeout(3000);

    const latest = await queryGroupMessages(page, group.id, '0', 20);
    const latestIds = latest.messages?.map((message) => message.id) || [];
    log.info({ result: latest.result, keys: Object.keys(latest), count: latestIds.length, first: latestIds[0], last: latestIds.at(-1) }, 'latest messages');

    const oldest = latestIds[0];
    if (oldest) {
      const older = await queryGroupMessages(page, group.id, String(oldest), 20);
      const olderIds = older.messages?.map((message) => message.id) || [];
      log.info({ result: older.result, keys: Object.keys(older), count: olderIds.length, first: olderIds[0], last: olderIds.at(-1), sampleLast: older.messages?.at(-1) }, 'older messages');
    }
  } finally {
    await context.close();
  }
}

main().catch((error) => {
  log.fatal({ err: error instanceof Error ? error.message : String(error) }, 'probe-history crashed');
  process.exit(1);
});
