import type { Page } from 'playwright';
import { launchWeiboContext } from './browser.js';
import { loadConfig } from './config.js';
import { queryGroupMessages } from './weibo-api.js';
import { gotoWithRetry } from './utils/navigation.js';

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
    console.log('latest result', latest.result, 'keys', Object.keys(latest));
    console.log('latest count', latestIds.length);
    console.log('latest ids', latestIds[0], latestIds.at(-1));

    const oldest = latestIds[0];
    if (oldest) {
      const older = await queryGroupMessages(page, group.id, String(oldest), 20);
      const olderIds = older.messages?.map((message) => message.id) || [];
      console.log('older result', older.result, 'keys', Object.keys(older));
      console.log('older count', olderIds.length);
      console.log('older ids', olderIds[0], olderIds.at(-1));
      console.log('older sample', older.messages?.at(-1));
    }
  } finally {
    await context.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
