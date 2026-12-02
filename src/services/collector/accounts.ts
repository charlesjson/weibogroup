import type { WeiboReader } from '../../weibo/api.js';
import type { ChatDatabase } from '../../db/index.js';
import { rootLogger, type Logger } from '../../logger.js';
import { queryContacts } from '../../weibo/api.js';
import { isRecord } from '../../utils/helpers.js';
import type { AccountSessionGovernor } from './governor.js';
import type { RuntimeAccount } from './types.js';
import { BoundedOperationalError } from '../../utils/error-summary.js';

export async function loadRuntimeAccounts(db: ChatDatabase): Promise<RuntimeAccount[]> {
  const accounts: {
    id: string;
    ownerUserId: string;
    configId: string;
    label: string;
    profileDir: string;
    enabled: boolean;
  }[] = (await db.accounts.listEnabledAccounts(true)).map((row) => {
    const id: string = String(row.accountId);
    const configId: string = String(row.configId || row.accountId);
    return {
      id,
      ownerUserId: String(row.ownerUserId),
      configId,
      label: String(row.screenName || row.label || id),
      profileDir: String(row.profileDir || `.weibo-profile-${id}`),
      enabled: true,
    };
  });
  rootLogger.info({ count: accounts.length }, 'accounts loaded');
  return accounts;
}

export async function syncContactGroups(
  db: ChatDatabase,
  page: WeiboReader,
  account: RuntimeAccount,
  log: Logger,
  governor?: AccountSessionGovernor,
): Promise<void> {
  log.info('syncing contact groups');
  const contacts: unknown = governor
    ? await governor.execute('job', () => queryContacts(page, 200))
    : await queryContacts(page, 200);
  if (!isRecord(contacts) || !Array.isArray(contacts.contacts)) {
    log.warn('contacts response missing or malformed');
    return;
  }

  let groupCount: number = 0;
  try {
    const contactList: unknown[] = contacts.contacts;
    for (const contact of contactList) {
      if (!isRecord(contact) || !isRecord(contact.user)) continue;
      const user: Record<string, unknown> = contact.user;
      const id: unknown = user.idstr ?? user.id;
      const name: unknown = user.name ?? user.screen_name;
      const isGroupConversation: boolean = Number(user.type) === 2;
      if (id == null || name == null || !isGroupConversation) continue;
      await db.groups.upsertGroup(account.id, String(id), String(name), user, false);
      groupCount += 1;
    }

    const pruned: number = await db.messages.pruneNonGroupConversations(account.id);
    log.info({ groupCount, pruned }, 'contact groups synced');
  } catch (error: unknown) {
    throw new BoundedOperationalError(`contact group persistence failed for ${account.id}`, error);
  }
}
