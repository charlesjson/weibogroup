import { and, asc, desc, eq, sql } from 'drizzle-orm';
import {
  accounts,
  crawlSessions,
  groups,
  historyJobs,
  keywordHits,
  messageAssets,
  messages,
  users,
} from './schema.js';
import { ChatDatabaseBase } from './base.js';
import { nowEpochSql } from './shared.js';
import { mapCrawlSessionRow, type GroupRealtimeState, type StoredAccount } from './types.js';

export class ChatDatabaseAccounts extends ChatDatabaseBase {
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
    return this.first(this.db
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
      .limit(1));
  }

  async getAccountByConfigId(configId: string): Promise<Record<string, unknown> | undefined> {
    return this.first(this.db
      .select({ accountId: accounts.accountId, configId: accounts.configId })
      .from(accounts)
      .where(eq(accounts.configId, configId))
      .limit(1));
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

  async upsertGroup(accountId: string, groupId: string, name: string, rawJson?: unknown, tracked = true): Promise<void> {
    await this.db
      .insert(groups)
      .values({
        accountId,
        groupId,
        name,
        tracked: tracked ? 1 : 0,
        rawJson: rawJson == null ? null : JSON.stringify(rawJson),
        updatedAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: [groups.accountId, groups.groupId],
        set: {
          name: sql`excluded.name`,
          tracked: sql`CASE WHEN excluded.tracked = 1 THEN 1 ELSE groups.tracked END`,
          rawJson: sql`coalesce(excluded.raw_json, groups.raw_json)`,
          updatedAt: nowEpochSql,
        },
      })
      .execute();
  }

  async setGroupTracked(accountId: string, groupId: string, tracked: boolean): Promise<void> {
    await this.db
      .update(groups)
      .set({ tracked: tracked ? 1 : 0, updatedAt: nowEpochSql })
      .where(and(eq(groups.accountId, accountId), eq(groups.groupId, groupId)))
      .execute();
  }

  async listGroups(accountId?: string): Promise<Array<Record<string, unknown>>> {
    const latestSessionSq = this.db
      .select({
        maxId: sql<number>`MAX(${crawlSessions.id})`.as('max_id'),
        accountId: crawlSessions.accountId,
        groupId: crawlSessions.groupId,
      })
      .from(crawlSessions)
      .groupBy(crawlSessions.accountId, crawlSessions.groupId)
      .as('latest_sess');

    return this.db
      .select({
        accountId: groups.accountId,
        groupId: groups.groupId,
        name: groups.name,
        tracked: groups.tracked,
        messageCount: sql<number>`count(${messages.messageId})`,
        firstMessageTime: sql<number | null>`min(${messages.messageTime})`,
        lastMessageTime: sql<number | null>`max(${messages.messageTime})`,
        newestMid: crawlSessions.sessionNewest,
        oldestMid: crawlSessions.sessionOldest,
        lastPollAt: crawlSessions.lastPollAt,
        gapFilledAt: crawlSessions.gapFilledAt,
      })
      .from(groups)
      .leftJoin(
        messages,
        and(eq(messages.accountId, groups.accountId), eq(messages.groupId, groups.groupId), eq(messages.isDeleted, 0)),
      )
      .leftJoin(latestSessionSq, and(
        eq(latestSessionSq.accountId, groups.accountId),
        eq(latestSessionSq.groupId, groups.groupId),
      ))
      .leftJoin(crawlSessions, eq(crawlSessions.id, latestSessionSq.maxId))
      .where(accountId ? eq(groups.accountId, accountId) : undefined)
      .groupBy(
        groups.accountId,
        groups.groupId,
        groups.name,
        groups.tracked,
        crawlSessions.sessionNewest,
        crawlSessions.sessionOldest,
        crawlSessions.lastPollAt,
        crawlSessions.gapFilledAt,
      )
      .orderBy(asc(groups.name))
      .execute() as Promise<Array<Record<string, unknown>>>;
  }

  async listGroupRealtimeStates(accountId?: string): Promise<GroupRealtimeState[]> {
    const rows = await this.db
      .select({
        accountId: groups.accountId,
        groupId: groups.groupId,
        messageCount: sql<number>`count(${messages.messageId})`,
        lastMessageTime: sql<number | null>`max(${messages.messageTime})`,
        newestMessageId: sql<string | null>`(
          SELECT ${messages.messageId}
          FROM ${messages}
          WHERE ${messages.accountId} = ${groups.accountId}
            AND ${messages.groupId} = ${groups.groupId}
            AND ${messages.isDeleted} = 0
          ORDER BY ${messages.messageTime} DESC, ${this.messageIdOrderExpr(messages.messageId)} DESC
          LIMIT 1
        )`,
      })
      .from(groups)
      .leftJoin(
        messages,
        and(eq(messages.accountId, groups.accountId), eq(messages.groupId, groups.groupId), eq(messages.isDeleted, 0)),
      )
      .where(accountId ? eq(groups.accountId, accountId) : undefined)
      .groupBy(groups.accountId, groups.groupId)
      .orderBy(asc(groups.accountId), asc(groups.groupId))
      .execute();
    return rows.map((row) => ({
      accountId: String(row.accountId),
      groupId: String(row.groupId),
      newestMessageId: row.newestMessageId == null ? undefined : String(row.newestMessageId),
      lastMessageTime: row.lastMessageTime == null ? undefined : Number(row.lastMessageTime),
      messageCount: Number(row.messageCount || 0),
    }));
  }

  async trackedGroups(accountId: string): Promise<Array<{ accountId: string; groupId: string; name: string }>> {
    return this.db
      .select({ accountId: groups.accountId, groupId: groups.groupId, name: groups.name })
      .from(groups)
      .where(and(eq(groups.accountId, accountId), eq(groups.tracked, 1)))
      .orderBy(asc(groups.name))
      .execute();
  }
}
