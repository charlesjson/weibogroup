import type { Page } from 'playwright';
import { launchWeiboContext } from '../weibo/browser.js';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger, type Logger } from '../logger.js';
import { queryGroupMessages } from '../weibo/api.js';
import { gotoWithRetry } from '../utils/navigation.js';

const log: Logger = rootLogger.child({ module: 'probe-history' });

async function main() {
  const config = loadConfig();
  const db = await ChatDatabase.open(config.databaseUrl);
  const accounts = await db.accounts.listAccounts();
  const account = accounts[0];
  if (!account) throw new Error('No accounts in database. Add an account from the admin UI first.');
  const accountId = String(account.accountId);
  const groups = await db.groups.trackedGroups(accountId);
  const group = groups[0];
  if (!group) throw new Error(`No tracked groups for account ${accountId}. Enable group tracking in the admin UI first.`);

  const context = await launchWeiboContext({ ...config, headless: true }, String(account.profileDir || config.profileDir));
  try {
    const page = context.pages()[0] || await context.newPage();
    const origin = new URL(config.chatUrl).origin;
    await gotoWithRetry(page, `${origin}/robots.txt`, 6, 'probe-history');
    await page.waitForTimeout(3000);

    const latest = await queryGroupMessages(page, group.groupId, '0', 20);
    const latestIds = latest.messages?.map((message) => message.id) || [];
    log.info({ result: latest.result, keys: Object.keys(latest), count: latestIds.length, first: latestIds[0], last: latestIds.at(-1) }, 'latest messages');

    const oldest = latestIds[0];
    if (oldest) {
      const older = await queryGroupMessages(page, group.groupId, String(oldest), 20);
      const olderIds = older.messages?.map((message) => message.id) || [];
      log.info({ result: older.result, keys: Object.keys(older), count: olderIds.length, first: olderIds[0], last: olderIds.at(-1), sampleLast: older.messages?.at(-1) }, 'older messages');
    }
  } finally {
    await context.close();
    await db.close();
  }
}

main().catch((error: unknown) => {
  log.fatal({ err: error instanceof Error ? error.message : String(error) }, 'probe-history crashed');
  process.exit(1);
});
