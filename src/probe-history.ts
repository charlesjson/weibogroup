import type { Page } from 'playwright';
import { launchWeiboContext } from './browser.js';
import { loadConfig } from './config.js';

const source = '209678993';

async function queryMessages(page: Page, groupId: string, maxMid: string) {
  const url = new URL('https://api.weibo.com/webim/groupchat/query_messages.json');
  url.searchParams.set('convert_emoji', '1');
  url.searchParams.set('query_sender', '1');
  url.searchParams.set('count', '20');
  url.searchParams.set('id', groupId);
  url.searchParams.set('max_mid', maxMid);
  url.searchParams.set('source', source);
  url.searchParams.set('t', String(Date.now()));

  return page.evaluate(async (requestUrl) => {
    const response = await fetch(requestUrl, {
      credentials: 'include',
      headers: {
        accept: 'application/json, text/plain, */*',
      },
    });
    return response.json();
  }, url.toString()) as Promise<{ result?: boolean; messages?: Array<{ id: number; time: number; content?: string }>; [key: string]: unknown }>;
}

async function main() {
  const config = loadConfig();
  const group = config.targetGroups[0];
  if (!group.id) throw new Error(`Missing id for group ${group.name}`);

  const context = await launchWeiboContext({ ...config, headless: true });
  try {
    const page = context.pages()[0] || await context.newPage();
    await page.goto(config.chatUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);

    const latest = await queryMessages(page, group.id, '0');
    const latestIds = latest.messages?.map((message) => message.id) || [];
    console.log('latest result', latest.result, 'keys', Object.keys(latest));
    console.log('latest count', latestIds.length);
    console.log('latest ids', latestIds[0], latestIds.at(-1));

    const oldest = latestIds[0];
    if (oldest) {
      const older = await queryMessages(page, group.id, String(oldest));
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
