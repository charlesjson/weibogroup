import type { Page } from 'playwright';
import type { AccountConfig, AppConfig, TargetGroupConfig } from '../../config.js';
import { ChatDatabase } from '../../db/index.js';
import { rootLogger, type Logger } from '../../logger.js';
import { queryContacts } from '../../weibo/api.js';
import { isRecord } from '../../utils/helpers.js';
import { syncConfiguredGroupTracking } from '../group-tracking.js';
import type { ResolvedGroup, RuntimeAccount } from './types.js';

function accountConfigsById(config: AppConfig): Map<string, AccountConfig> {
  return new Map(config.accounts.map((account) => [account.id, account]));
}

async function seedConfigAccounts(db: ChatDatabase, config: AppConfig): Promise<void> {
  for (const account of config.accounts) {
    const existing = await db.accounts.getAccountByConfigId(account.id);
    const effectiveId = existing ? String(existing.accountId) : account.id;
    await db.accounts.upsertAccount({
      accountId: effectiveId,
      configId: account.id,
      label: account.label || account.id,
      profileDir: account.profileDir,
      enabled: account.enabled !== false,
    });

    for (const group of account.targetGroups || []) {
      if (!group.id) continue;
      await syncConfiguredGroupTracking(db, effectiveId, {
        id: group.id,
        name: group.name,
        tracked: group.tracked,
      });
    }
  }
}

export async function loadRuntimeAccounts(
  db: ChatDatabase,
  config: AppConfig,
  opts: { seed?: boolean } = {},
): Promise<RuntimeAccount[]> {
  // Seed YAML-configured accounts only when asked (collector startup). Running
  // it on every supervisor reconcile let the config overwrite DB state, so an
  // account disabled in the UI came back on the next 15 s tick (F-SEED); the DB
  // is the runtime source of truth between restarts.
  if (opts.seed) await seedConfigAccounts(db, config);
  const configs = accountConfigsById(config);

  const accounts = (await db.accounts.listEnabledAccounts())
    .map((row) => {
      const id = String(row.accountId);
      const configId = String(row.configId || row.accountId);
      const configured = configs.get(configId);
      return {
        id,
        configId,
        label: String(row.screenName || row.label || id),
        profileDir: String(row.profileDir || configured?.profileDir || `.weibo-profile-${id}`),
        enabled: true,
        configuredGroups: configured?.targetGroups || [],
      };
    });
  rootLogger.info({ count: accounts.length }, 'accounts loaded');
  return accounts;
}

export async function syncContactGroups(db: ChatDatabase, page: Page, account: RuntimeAccount, log: Logger): Promise<void> {
  log.info('syncing contact groups');
  const contacts = await queryContacts(page, 200);
  if (!isRecord(contacts) || !Array.isArray(contacts.contacts)) {
    log.warn('contacts response missing or malformed');
    return;
  }

  let groupCount = 0;
  for (const contact of contacts.contacts) {
    if (!isRecord(contact) || !isRecord(contact.user)) continue;
    const user = contact.user;
    const id = user.idstr ?? user.id;
    const name = user.name ?? user.screen_name;
    const isGroupConversation = Number(user.type) === 2;
    if (id == null || name == null || !isGroupConversation) continue;
    await db.groups.upsertGroup(account.id, String(id), String(name), user, false);
    groupCount += 1;
  }

  for (const group of account.configuredGroups) {
    if (!group.id) continue;
    await syncConfiguredGroupTracking(db, account.id, {
      id: group.id,
      name: group.name,
      tracked: group.tracked,
    });
  }

  const pruned = await db.messages.pruneNonGroupConversations(account.id);
  log.info({ groupCount, pruned }, 'contact groups synced');
}

async function resolveConfiguredGroup(page: Page, account: RuntimeAccount, group: TargetGroupConfig): Promise<ResolvedGroup> {
  if (group.id) return { accountId: account.id, name: group.name, id: group.id };

  const contacts = await queryContacts(page, 200);
  if (!isRecord(contacts) || !Array.isArray(contacts.contacts)) throw new Error('Could not read contacts response while resolving group id.');

  for (const contact of contacts.contacts) {
    if (!isRecord(contact) || !isRecord(contact.user)) continue;
    const user = contact.user;
    const name = String(user.name ?? user.screen_name ?? '');
    const id = String(user.idstr ?? user.id ?? '');
    if (name === group.name && id) return { accountId: account.id, name, id };
  }

  throw new Error(`Could not resolve group id for "${group.name}" in account "${account.id}".`);
}

export async function trackedGroups(db: ChatDatabase, page: Page, account: RuntimeAccount, log: Logger): Promise<ResolvedGroup[]> {
  for (const group of account.configuredGroups) {
    const resolved = await resolveConfiguredGroup(page, account, group);
    log.info({ groupId: resolved.id, name: resolved.name }, 'configured group resolved');
    await syncConfiguredGroupTracking(db, account.id, {
      id: resolved.id,
      name: resolved.name,
      tracked: group.tracked,
    });
  }

  const groups = (await db.groups.trackedGroups(account.id)).map((group) => ({
    accountId: account.id,
    id: group.groupId,
    name: group.name,
  }));
  log.info({ count: groups.length, groups: groups.map((g) => g.name) }, 'tracked groups resolved');
  return groups;
}
