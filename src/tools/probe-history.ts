import { acquireHistoryCrawlerAccountLease, startAccountLeaseHeartbeat } from './history-crawl-core.js';
import { restoreAccount, type GoSession } from '../weibo/go-session.js';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger, type Logger } from '../logger.js';
import { queryGroupMessages } from '../weibo/api.js';
import { minMessageId } from '../utils/message-id.js';

const log: Logger = rootLogger.child({ module: 'probe-history' });

export async function withProbeSession(
  db: ChatDatabase,
  account: { accountId: string; configId: string | null },
  read: (session: GoSession) => Promise<void>,
) {
  const lease = await acquireHistoryCrawlerAccountLease(
    db,
    { accountId: account.accountId, leaseKey: account.configId || account.accountId },
    'probe',
  );
  let page: GoSession | undefined;
  const heartbeat = startAccountLeaseHeartbeat(lease, {
    onLeaseLost: () => {
      void page?.close();
    },
  });
  try {
    page = (await restoreAccount(db, account.accountId, undefined, lease)).session;
    if (!heartbeat.isLeaseHeld()) throw new Error('Probe lost the account lease');
    await read(page);
  } finally {
    await page?.close();
    await heartbeat.stop();
    if (heartbeat.isLeaseHeld()) await lease.release();
  }
}
async function main(): Promise<void> {
  const config: ReturnType<typeof loadConfig> = loadConfig();
  const db: ChatDatabase = await ChatDatabase.open(config.databaseUrl);
  try {
    const accounts: Awaited<ReturnType<typeof db.accounts.listAccounts>> = await db.accounts.listAccounts();
    const account: (typeof accounts)[number] | undefined = accounts[0];
    if (!account) throw new Error('No accounts in database. Add an account from the admin UI first.');
    const accountId: string = String(account.accountId);
    const groups: Awaited<ReturnType<typeof db.groups.trackedGroups>> =
      await db.groups.trackedGroups(accountId);
    const group: (typeof groups)[number] | undefined = groups[0];
    if (!group)
      throw new Error(
        `No tracked groups for account ${accountId}. Enable group tracking in the admin UI first.`,
      );

    await withProbeSession(db, account, async (page) => {
      const latest: Awaited<ReturnType<typeof queryGroupMessages>> = await queryGroupMessages(
        page,
        group.groupId,
        '0',
        20,
      );
      const latestIds: Array<string | number> = latest.messages?.map((message) => message.id) || [];
      log.info(
        {
          result: latest.result,
          keys: Object.keys(latest),
          count: latestIds.length,
          first: latestIds[0],
          last: latestIds.at(-1),
        },
        'latest messages',
      );

      const oldest = minMessageId(latestIds);
      if (oldest) {
        const older: Awaited<ReturnType<typeof queryGroupMessages>> = await queryGroupMessages(
          page,
          group.groupId,
          String(oldest),
          20,
        );
        const olderIds: Array<string | number> = older.messages?.map((message) => message.id) || [];
        log.info(
          {
            result: older.result,
            keys: Object.keys(older),
            count: olderIds.length,
            first: olderIds[0],
            last: olderIds.at(-1),
          },
          'older messages',
        );
      }
    });
  } finally {
    await db.close();
  }
}

if (/probe-history\.[tj]s$/.test(process.argv[1] ?? ''))
  main().catch((error: unknown) => {
    log.fatal({ err: error instanceof Error ? error.message : String(error) }, 'probe-history crashed');
    process.exit(1);
  });
