import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  accounts,
  crawlSessions,
  groups,
  historyJobs,
  keywordHits,
  messageAssets,
  messages,
  users,
} from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';
import type { StoredAccount } from '../types.js';

export class AccountsRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async upsertAccount(account: StoredAccount): Promise<void> {
    await this.db
      .insert(accounts)
      .values({
        accountId: account.accountId,
        configId: account.configId ?? null,
        label: account.label ?? null,
        profileDir: account.profileDir,
        uid: account.uid ?? null,
        screenName: account.screenName ?? null,
        avatarUrl: account.avatarUrl ?? null,
        enabled: account.enabled === false ? 0 : 1,
        rawJson: account.rawJson == null ? null : JSON.stringify(account.rawJson),
        updatedAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: accounts.accountId,
        set: {
          configId: sql`coalesce(excluded.config_id, accounts.config_id)`,
          label: sql`coalesce(excluded.label, accounts.label)`,
          profileDir: sql`excluded.profile_dir`,
          uid: sql`coalesce(excluded.uid, accounts.uid)`,
          screenName: sql`coalesce(excluded.screen_name, accounts.screen_name)`,
          avatarUrl: sql`coalesce(excluded.avatar_url, accounts.avatar_url)`,
          enabled: sql`excluded.enabled`,
          rawJson: sql`coalesce(excluded.raw_json, accounts.raw_json)`,
          updatedAt: nowEpochSql,
        },
      })
      .execute();
  }

  async updateAccountCookies(accountId: string, cookies: unknown): Promise<void> {
    await this.db
      .update(accounts)
      .set({ cookiesJson: JSON.stringify(cookies), updatedAt: nowEpochSql })
      .where(eq(accounts.accountId, accountId))
      .execute();
  }

  async listAccounts(): Promise<Array<Record<string, unknown>>> {
    return this.db
      .select({
        accountId: accounts.accountId,
        configId: accounts.configId,
        label: accounts.label,
        profileDir: accounts.profileDir,
        uid: accounts.uid,
        screenName: accounts.screenName,
        avatarUrl: accounts.avatarUrl,
        enabled: accounts.enabled,
        groupCount: sql<number>`count(distinct ${groups.groupId})`,
        messageCount: sql<number>`count(distinct ${messages.groupId} || ':' || ${messages.messageId})`,
      })
      .from(accounts)
      .leftJoin(groups, eq(groups.accountId, accounts.accountId))
      .leftJoin(messages, and(eq(messages.accountId, accounts.accountId), eq(messages.isDeleted, 0)))
      .groupBy(accounts.accountId)
      .orderBy(desc(accounts.updatedAt), asc(accounts.accountId))
      .execute() as Promise<Array<Record<string, unknown>>>;
  }

  async getAccount(accountId: string): Promise<Record<string, unknown> | undefined> {
    const rows = await this.db
      .select({
        accountId: accounts.accountId,
        configId: accounts.configId,
        label: accounts.label,
        profileDir: accounts.profileDir,
        uid: accounts.uid,
        screenName: accounts.screenName,
        avatarUrl: accounts.avatarUrl,
        enabled: accounts.enabled,
        cookiesJson: accounts.cookiesJson,
      })
      .from(accounts)
      .where(eq(accounts.accountId, accountId))
      .limit(1);
    return rows[0];
  }

  async getAccountByConfigId(configId: string): Promise<Record<string, unknown> | undefined> {
    const rows = await this.db
      .select({ accountId: accounts.accountId, configId: accounts.configId })
      .from(accounts)
      .where(eq(accounts.configId, configId))
      .limit(1);
    return rows[0];
  }

  async renameAccount(oldId: string, newId: string): Promise<void> {
    if (oldId === newId) return;
    await this.db.transaction(async (tx) => {
      await tx.update(groups).set({ accountId: newId }).where(eq(groups.accountId, oldId)).execute();
      await tx.update(messages).set({ accountId: newId }).where(eq(messages.accountId, oldId)).execute();
      await tx.update(users).set({ accountId: newId }).where(eq(users.accountId, oldId)).execute();
      await tx.update(messageAssets).set({ accountId: newId }).where(eq(messageAssets.accountId, oldId)).execute();
      await tx.update(crawlSessions).set({ accountId: newId }).where(eq(crawlSessions.accountId, oldId)).execute();
      await tx.update(historyJobs).set({ accountId: newId }).where(eq(historyJobs.accountId, oldId)).execute();
      await tx.update(keywordHits).set({ accountId: newId }).where(eq(keywordHits.accountId, oldId)).execute();
      await tx.update(accounts).set({ accountId: newId }).where(eq(accounts.accountId, oldId)).execute();
    });
  }
}
