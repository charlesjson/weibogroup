import type { Page } from 'playwright';
import { ChatDatabase } from '../../db/index.js';
import { rootLogger, type Logger } from '../../logger.js';
import { queryContacts } from '../../weibo/api.js';
import { isRecord } from '../../utils/helpers.js';
import type { AccountSessionGovernor } from './governor.js';
import type { ResolvedGroup, RuntimeAccount } from './types.js';
import { BoundedOperationalError } from '../../utils/error-summary.js';

export async function loadRuntimeAccounts(
  db: ChatDatabase,
): Promise<RuntimeAccount[]> {
  const accounts = (await db.accounts.listEnabledAccounts())
    .map((row) => {
      const id = String(row.accountId);
      const configId = String(row.configId || row.accountId);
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
  page: Page,
  account: RuntimeAccount,
  log: Logger,
  governor?: AccountSessionGovernor,
): Promise<void> {
  log.info('syncing contact groups');
  const contacts = governor
    ? await governor.execute('job', () => queryContacts(page, 200))
    : await queryContacts(page, 200);
  if (!isRecord(contacts) || !Array.isArray(contacts.contacts)) {
    log.warn('contacts response missing or malformed');
    return;
  }

  let groupCount = 0;
  try {
    const contactList: unknown[] = contacts.contacts;
    for (const contact of contactList) {
      if (!isRecord(contact) || !isRecord(contact.user)) continue;
      const user = contact.user;
      const id = user.idstr ?? user.id;
      const name = user.name ?? user.screen_name;
      const isGroupConversation = Number(user.type) === 2;
      if (id == null || name == null || !isGroupConversation) continue;
      await db.groups.upsertGroup(account.id, String(id), String(name), user, false);
      groupCount += 1;
    }

    const pruned = await db.messages.pruneNonGroupConversations(account.id);
    log.info({ groupCount, pruned }, 'contact groups synced');
  } catch (error) {
    throw new BoundedOperationalError(`contact group persistence failed for ${account.id}`, error);
  }
}

export async function trackedGroups(db: ChatDatabase, page: Page, account: RuntimeAccount, log: Logger): Promise<ResolvedGroup[]> {
  const groups = (await db.groups.trackedGroups(account.id)).map((group) => ({
    accountId: account.id,
    id: group.groupId,
    name: group.name,
  }));
  log.info({ count: groups.length, groups: groups.map((g) => g.name) }, 'tracked groups resolved');
  return groups;
}
