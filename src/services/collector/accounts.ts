import type { WeiboReader } from '../../weibo/api.js';
import type { ChatDatabase } from '../../db/index.js';
import { rootLogger, type Logger } from '../../logger.js';
import { queryContacts, queryJoinGroups } from '../../weibo/api.js';
import { isRecord } from '../../utils/helpers.js';
import type { AccountSessionGovernor } from './governor.js';
import type { RuntimeAccount } from './types.js';
import { BoundedOperationalError } from '../../utils/error-summary.js';

export async function loadRuntimeAccounts(
  db: ChatDatabase,
  collectibleOnly = true,
): Promise<RuntimeAccount[]> {
  const accounts: RuntimeAccount[] = (await db.accounts.listEnabledAccounts(collectibleOnly)).map((row) => {
    const id: string = String(row.accountId);
    const configId: string = String(row.configId || row.accountId);
    return {
      id,
      ownerUserId: String(row.ownerUserId),
      configId,
      sessionGeneration: row.sessionGeneration,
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
    const seenIds = new Set<string>();
    const contactList: unknown[] = contacts.contacts;
    for (const contact of contactList) {
      if (!isRecord(contact) || !isRecord(contact.user)) continue;
      const user: Record<string, unknown> = contact.user;
      const id: unknown = user.idstr ?? user.id;
      const name: unknown = user.name ?? user.screen_name;
      const isGroupConversation: boolean = Number(user.type) === 2;
      if (id == null || name == null || !isGroupConversation) continue;
      const gid = String(id);
      seenIds.add(gid);
      await db.groups.upsertGroup(account.id, gid, String(name), user, false);
      groupCount += 1;
    }

    // Supplement contact conversations with joined group-chat list when available.
    try {
      const joined = await queryJoinGroups(page);
      if (isRecord(joined) && Array.isArray(joined.join_groups)) {
        for (const item of joined.join_groups) {
          if (!isRecord(item)) continue;
          const rawId = item.id ?? item.gid ?? item.group_id;
          const rawName = item.name ?? item.screen_name;
          if (rawId == null || rawName == null) continue;
          const gid = String(rawId);
          if (!/^\d+$/.test(gid) || seenIds.has(gid)) continue;
          seenIds.add(gid);
          await db.groups.upsertGroup(account.id, gid, String(rawName), item, false);
          groupCount += 1;
        }
      }
    } catch {
      // Optional supplement; contacts.json remains authoritative if unsupported.
    }

    const pruned: number = await db.messages.pruneNonGroupConversations(account.id);
    log.info({ groupCount, pruned }, 'contact groups synced');
  } catch (error: unknown) {
    throw new BoundedOperationalError(`contact group persistence failed for ${account.id}`, error);
  }
}
