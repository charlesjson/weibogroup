import { and, asc, eq, inArray, isNotNull, isNull, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  accountLeases,
  accountOnboardingSessions,
  accounts,
  alertEvents,
  crawlCommands,
  crawlSessions,
  groupMembers,
  groupMessageCounts,
  groups,
  historyJobs,
  messageAssets,
  messages,
  monitorRules,
  ruleHits,
  users,
  workerHeartbeats,
} from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';
import type { AccountSessionStatus, StoredAccount } from '../types.js';
import type { QueryResult } from 'pg';
import type { PrimaryInfoResult } from '../../weibo/api.js';

export interface AccountListItem {
  accountId: string;
  configId: string | null;
  label: string | null;
  profileDir: string;
  uid: string | null;
  screenName: string | null;
  avatarUrl: string | null;
  enabled: number;
  archivedAt: number | null;
  displayOrder: number | null;
  groupCount: number;
  messageCount: number;
}

export interface AccountListCursor {
  displayOrder: number | null;
  accountId: string;
}

export interface AccountListPage {
  accounts: AccountListItem[];
  nextCursor?: AccountListCursor;
}

export type AccountManagementState = 'active' | 'archived' | 'all';

export interface AccountPurgeResult {
  accountId: string;
  deleted: {
    messages: number;
    assets: number;
    groups: number;
    users: number;
    members: number;
    historyJobs: number;
    crawlSessions: number;
    crawlCommands: number;
    alertEvents: number;
    ruleHits: number;
  };
}

export class AccountsRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  /** Manual creation, QR creation and legacy alias writers share the identity
   * namespace. Lock all keys in the same order before checking either column. */
  async insertNewAccount(account: StoredAccount): Promise<boolean> {
    return this.writeAccount(account, false);
  }
  async upsertAccount(account: StoredAccount): Promise<boolean> {
    return this.writeAccount(account, true);
  }

  private async writeAccount(account: StoredAccount, allowRefresh: boolean): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const keys = [...new Set([account.accountId, ...(account.uid ? [account.uid] : [])])].sort();
      for (const key of keys)
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'weibogroup:weibo-uid:' + key}))`);
      const owners = await tx
        .select({ id: accounts.accountId, owner: accounts.ownerUserId })
        .from(accounts)
        .where(or(inArray(accounts.accountId, keys), inArray(accounts.uid, keys)));
      if (
        owners.some(
          (row) => !allowRefresh || row.id !== account.accountId || row.owner !== account.ownerUserId,
        )
      )
        return false;
      const insert = tx.insert(accounts).values({
        accountId: account.accountId,
        ownerUserId: account.ownerUserId,
        configId: account.configId ?? null,
        label: account.label ?? null,
        profileDir: account.profileDir,
        uid: account.uid ?? null,
        screenName: account.screenName ?? null,
        avatarUrl: account.avatarUrl ?? null,
        enabled: account.enabled === false ? 0 : 1,
        rawJson: account.rawJson ?? null,
        archivedAt: account.archivedAt ?? null,
        updatedAt: nowEpochSql,
        ...(account.cookiesJson != null ? { cookiesJson: JSON.stringify(account.cookiesJson) } : {}),
        ...(account.sessionStatus
          ? { sessionStatus: account.sessionStatus, sessionCheckedAt: nowEpochSql }
          : {}),
      });
      if (!allowRefresh)
        return (
          (
            await insert
              .onConflictDoNothing({ target: accounts.accountId })
              .returning({ id: accounts.accountId })
          ).length === 1
        );
      const rows = await insert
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
          // A user-originated onboarding/create may refresh its own account but
          // must never mutate an account already claimed by another user.
          ...(account.ownerUserId ? { setWhere: eq(accounts.ownerUserId, account.ownerUserId) } : {}),
        })
        .returning({ accountId: accounts.accountId })
        .execute();
      return rows.length > 0;
    });
  }

  async updateSessionStatus(
    accountId: string,
    status: AccountSessionStatus,
    checkedAt?: number,
    generation?: number,
  ): Promise<void> {
    await this.db
      .update(accounts)
      .set({ sessionStatus: status, sessionCheckedAt: checkedAt ?? nowEpochSql, updatedAt: nowEpochSql })
      .where(
        and(
          eq(accounts.accountId, accountId),
          generation === undefined ? undefined : eq(accounts.sessionGeneration, generation),
        ),
      )
      .execute();
  }

  async getSessionStatus(accountId: string): Promise<AccountSessionStatus> {
    const rows: { sessionStatus: string }[] = await this.db
      .select({ sessionStatus: accounts.sessionStatus })
      .from(accounts)
      .where(eq(accounts.accountId, accountId))
      .limit(1);
    return String(rows[0]?.sessionStatus || 'unknown') as AccountSessionStatus;
  }

  async listCrawlerAccounts(
    ownerUserId?: string,
    page: { accountId?: string; limit?: number; offset?: number } = {},
  ): Promise<
    Array<{
      accountId: string;
      configId: string | null;
      label: string | null;
      screenName: string | null;
      enabled: number;
      sessionStatus: AccountSessionStatus;
      sessionCheckedAt: number | null;
    }>
  > {
    const query = this.db
      .select({
        accountId: accounts.accountId,
        ownerUserId: accounts.ownerUserId,
        configId: accounts.configId,
        label: accounts.label,
        screenName: accounts.screenName,
        enabled: accounts.enabled,
        sessionStatus: accounts.sessionStatus,
        sessionCheckedAt: accounts.sessionCheckedAt,
      })
      .from(accounts)
      .where(
        and(
          isNull(accounts.archivedAt),
          page.accountId ? eq(accounts.accountId, page.accountId) : undefined,
          ownerUserId ? eq(accounts.ownerUserId, ownerUserId) : undefined,
        ),
      )
      .orderBy(asc(accounts.accountId)) satisfies SQLWrapper;
    const rows: {
      accountId: string;
      ownerUserId: string;
      configId: string | null;
      label: string | null;
      screenName: string | null;
      enabled: number;
      sessionStatus: string;
      sessionCheckedAt: number | null;
    }[] = await (
      page.limit === undefined ? query : query.limit(page.limit).offset(page.offset ?? 0)
    ).execute();
    return rows.map((row) => ({
      accountId: String(row.accountId),
      configId: row.configId == null ? null : String(row.configId),
      label: row.label == null ? null : String(row.label),
      screenName: row.screenName == null ? null : String(row.screenName),
      enabled: Number(row.enabled || 0),
      sessionStatus: String(row.sessionStatus || 'unknown') as AccountSessionStatus,
      sessionCheckedAt: row.sessionCheckedAt == null ? null : Number(row.sessionCheckedAt),
    }));
  }

  async refreshVerifiedProfile(
    accountId: string,
    owner: string,
    uid: string,
    primary: PrimaryInfoResult,
    generation?: number,
  ): Promise<boolean> {
    const profile = primary.profile!;
    const rows = await this.db
      .update(accounts)
      .set({
        uid,
        screenName: profile.screen_name || profile.name,
        avatarUrl: profile.profileImageUrl,
        rawJson: primary,
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          eq(accounts.accountId, accountId),
          eq(accounts.ownerUserId, owner),
          eq(accounts.enabled, 1),
          generation === undefined ? undefined : eq(accounts.sessionGeneration, generation),
          isNull(accounts.archivedAt),
        ),
      )
      .returning({ id: accounts.accountId });
    return rows.length === 1;
  }

  async rotateCookies(
    accountId: string,
    owner: string,
    previous: string | null,
    next: string,
    generation?: number,
    lease?: { leaseKey: string; owner: string },
  ): Promise<boolean> {
    const rows = await this.db
      .update(accounts)
      .set({ cookiesJson: next, updatedAt: nowEpochSql })
      .where(
        and(
          eq(accounts.accountId, accountId),
          eq(accounts.ownerUserId, owner),
          generation === undefined ? undefined : eq(accounts.sessionGeneration, generation),
          lease
            ? sql`exists(select 1 from ${accountLeases} where ${accountLeases.accountId}=${lease.leaseKey}
            and ${accountLeases.owner}=${lease.owner} and ${accountLeases.expiresAt}>${nowEpochSql})`
            : undefined,
          previous === null ? isNull(accounts.cookiesJson) : eq(accounts.cookiesJson, previous),
        ),
      )
      .returning({ id: accounts.accountId });
    return rows.length === 1;
  }

  async updateAccountCookies(accountId: string, cookies: unknown): Promise<void> {
    await this.db
      .update(accounts)
      .set({ cookiesJson: JSON.stringify(cookies), updatedAt: nowEpochSql })
      .where(eq(accounts.accountId, accountId))
      .execute();
  }

  async updateAccount(
    accountId: string,
    patch: { label?: string | null; profileDir?: string; enabled?: boolean },
    ownerUserId?: string,
  ): Promise<void> {
    const set: {
      label?: string | null;
      profileDir?: string;
      enabled?: number;
      updatedAt: typeof nowEpochSql;
    } = { updatedAt: nowEpochSql };
    if ('label' in patch) set.label = patch.label && patch.label.trim() ? patch.label.trim() : null;
    if (patch.profileDir != null) set.profileDir = patch.profileDir;
    if (patch.enabled != null) set.enabled = patch.enabled ? 1 : 0;

    await this.db
      .update(accounts)
      .set(set)
      .where(
        and(
          eq(accounts.accountId, accountId),
          ownerUserId ? eq(accounts.ownerUserId, ownerUserId) : undefined,
        ),
      )
      .execute();
  }

  async setAccountOrder(orderedAccountIds: string[], ownerUserId?: string): Promise<boolean> {
    const uniqueAccountIds: string[] = Array.from(
      new Set(orderedAccountIds.map((id) => id.trim()).filter(Boolean)),
    );
    if (uniqueAccountIds.length === 0) return false;

    const currentAccounts: { accountId: string }[] = await this.db
      .select({ accountId: accounts.accountId })
      .from(accounts)
      .where(
        and(isNull(accounts.archivedAt), ownerUserId ? eq(accounts.ownerUserId, ownerUserId) : undefined),
      )
      .orderBy(asc(accounts.accountId))
      .execute();
    const currentAccountIds: string[] = currentAccounts.map((account) => account.accountId);
    const requestedAccountSet: Set<string> = new Set(uniqueAccountIds);
    if (
      uniqueAccountIds.length !== currentAccountIds.length ||
      currentAccountIds.some((accountId) => !requestedAccountSet.has(accountId))
    ) {
      return false;
    }

    const orderedRows: SQL<unknown> = sql.join(
      uniqueAccountIds.map((accountId, index) => sql`(${accountId}, ${index})`),
      sql`, `,
    );

    await this.db.execute(sql`
      UPDATE accounts AS a
      SET display_order = ordered.display_order::int
      FROM (VALUES ${orderedRows}) AS ordered(account_id, display_order)
      WHERE a.account_id = ordered.account_id
        AND (${ownerUserId ?? null}::text IS NULL OR a.owner_user_id = ${ownerUserId ?? null})
    `);
    return true;
  }

  async listAccounts(
    options: { state?: AccountManagementState; ownerUserId?: string } = {},
  ): Promise<AccountListItem[]> {
    // Aggregate groups and their maintained counts without scanning messages.
    const groupCounts = this.db
      .select({
        accountId: groups.accountId,
        count: sql<number>`count(*)::int`.as('group_count'),
      })
      .from(groups)
      .groupBy(groups.accountId)
      .as('account_group_counts') satisfies SQLWrapper;
    const messageCounts = this.db
      .select({
        accountId: groupMessageCounts.accountId,
        count: sql<number>`sum(${groupMessageCounts.messageCount})::int`.as('message_count'),
      })
      .from(groupMessageCounts)
      .groupBy(groupMessageCounts.accountId)
      .as('account_message_counts') satisfies SQLWrapper;

    const state: AccountManagementState = options.state ?? 'active';
    const stateWhere: SQL<unknown> | undefined =
      state === 'active'
        ? isNull(accounts.archivedAt)
        : state === 'archived'
          ? isNotNull(accounts.archivedAt)
          : undefined;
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
        archivedAt: accounts.archivedAt,
        displayOrder: accounts.displayOrder,
        sessionStatus: accounts.sessionStatus,
        groupCount: sql<number>`coalesce(${groupCounts.count}, 0)::int`,
        messageCount: sql<number>`coalesce(${messageCounts.count}, 0)::int`,
      })
      .from(accounts)
      .leftJoin(groupCounts, eq(groupCounts.accountId, accounts.accountId))
      .leftJoin(messageCounts, eq(messageCounts.accountId, accounts.accountId))
      .where(and(stateWhere, options.ownerUserId ? eq(accounts.ownerUserId, options.ownerUserId) : undefined))
      .orderBy(sql`${accounts.displayOrder} ASC NULLS LAST`, asc(accounts.accountId))
      .execute();
  }

  /** Keyset-paginated management/query listing, ordered like listAccounts(). */
  async listAccountsPage(options: {
    limit: number;
    cursor?: AccountListCursor;
    ownerUserId?: string;
  }): Promise<AccountListPage> {
    const limit: number = Math.max(1, Math.floor(options.limit));
    const groupCounts = this.db
      .select({
        accountId: groups.accountId,
        count: sql<number>`count(*)::int`.as('group_count'),
      })
      .from(groups)
      .groupBy(groups.accountId)
      .as('account_group_counts_page') satisfies SQLWrapper;
    const messageCounts = this.db
      .select({
        accountId: groupMessageCounts.accountId,
        count: sql<number>`sum(${groupMessageCounts.messageCount})::int`.as('message_count'),
      })
      .from(groupMessageCounts)
      .groupBy(groupMessageCounts.accountId)
      .as('account_message_counts_page') satisfies SQLWrapper;
    const displayOrder: SQL<number> = sql<number>`coalesce(${accounts.displayOrder}, 2147483647)`;
    const cursorWhere: SQL<unknown> | undefined = options.cursor
      ? sql`(${displayOrder}, ${accounts.accountId}) > (
        ${options.cursor.displayOrder ?? 2_147_483_647}, ${options.cursor.accountId}
      )`
      : undefined;
    const rows: {
      accountId: string;
      configId: string | null;
      label: string | null;
      profileDir: string;
      uid: string | null;
      screenName: string | null;
      avatarUrl: string | null;
      enabled: number;
      archivedAt: number | null;
      displayOrder: number | null;
      groupCount: number;
      messageCount: number;
    }[] = await this.db
      .select({
        accountId: accounts.accountId,
        configId: accounts.configId,
        label: accounts.label,
        profileDir: accounts.profileDir,
        uid: accounts.uid,
        screenName: accounts.screenName,
        avatarUrl: accounts.avatarUrl,
        enabled: accounts.enabled,
        archivedAt: accounts.archivedAt,
        displayOrder: accounts.displayOrder,
        groupCount: sql<number>`coalesce(${groupCounts.count}, 0)::int`,
        messageCount: sql<number>`coalesce(${messageCounts.count}, 0)::int`,
      })
      .from(accounts)
      .leftJoin(groupCounts, eq(groupCounts.accountId, accounts.accountId))
      .leftJoin(messageCounts, eq(messageCounts.accountId, accounts.accountId))
      .where(
        and(
          isNull(accounts.archivedAt),
          options.ownerUserId ? eq(accounts.ownerUserId, options.ownerUserId) : undefined,
          cursorWhere,
        ),
      )
      .orderBy(sql`${accounts.displayOrder} ASC NULLS LAST`, asc(accounts.accountId))
      .limit(limit + 1)
      .execute();
    const pageRows: ReturnType<typeof rows.slice> = rows.slice(0, limit);
    const hasMore: boolean = rows.length > limit;
    return {
      accounts: pageRows,
      nextCursor:
        hasMore && pageRows.length > 0
          ? {
              displayOrder:
                pageRows.at(-1)!.displayOrder == null ? null : Number(pageRows.at(-1)!.displayOrder),
              accountId: pageRows.at(-1)!.accountId,
            }
          : undefined,
    };
  }

  /**
   * Lightweight runtime read for the supervisor's reconcile tick (F-SEED):
   * no group/message count joins, enabled accounts only. `listAccounts` stays
   * the management-oriented query for the admin UI.
   */
  async listEnabledAccounts(collectibleOnly = false): Promise<
    Array<{
      accountId: string;
      ownerUserId: string;
      configId: string | null;
      label: string | null;
      screenName: string | null;
      profileDir: string;
      enabled: number;
      sessionGeneration: number;
    }>
  > {
    return this.db
      .select({
        accountId: accounts.accountId,
        ownerUserId: accounts.ownerUserId,
        configId: accounts.configId,
        label: accounts.label,
        screenName: accounts.screenName,
        profileDir: accounts.profileDir,
        enabled: accounts.enabled,
        sessionGeneration: accounts.sessionGeneration,
      })
      .from(accounts)
      .where(
        and(
          eq(accounts.enabled, 1),
          isNull(accounts.archivedAt),
          collectibleOnly ? sql`${accounts.sessionStatus} <> 'needs-login'` : undefined,
        ),
      )
      .orderBy(asc(accounts.accountId))
      .execute();
  }

  async accountForVerifiedUid(uid: string) {
    const rows = await this.db
      .select({
        accountId: accounts.accountId,
        ownerUserId: accounts.ownerUserId,
        profileDir: accounts.profileDir,
      })
      .from(accounts)
      .where(or(eq(accounts.uid, uid), eq(accounts.accountId, uid)))
      .limit(2);
    if (rows.length > 1) throw new Error('UID_TAKEN');
    return rows[0];
  }

  async getAccount(accountId: string, ownerUserId?: string): Promise<Record<string, unknown> | undefined> {
    const rows: {
      accountId: string;
      ownerUserId: string;
      configId: string | null;
      label: string | null;
      profileDir: string;
      uid: string | null;
      screenName: string | null;
      avatarUrl: string | null;
      enabled: number;
      archivedAt: number | null;
      cookiesJson: string | null;
    }[] = await this.db
      .select({
        accountId: accounts.accountId,
        ownerUserId: accounts.ownerUserId,
        configId: accounts.configId,
        label: accounts.label,
        profileDir: accounts.profileDir,
        uid: accounts.uid,
        screenName: accounts.screenName,
        avatarUrl: accounts.avatarUrl,
        enabled: accounts.enabled,
        archivedAt: accounts.archivedAt,
        sessionGeneration: accounts.sessionGeneration,
        cookiesJson: accounts.cookiesJson,
      })
      .from(accounts)
      .where(
        and(
          eq(accounts.accountId, accountId),
          ownerUserId ? eq(accounts.ownerUserId, ownerUserId) : undefined,
        ),
      )
      .limit(1);
    return rows[0];
  }

  async getAccountByConfigId(configId: string): Promise<Record<string, unknown> | undefined> {
    const rows: { accountId: string; configId: string | null }[] = await this.db
      .select({ accountId: accounts.accountId, configId: accounts.configId })
      .from(accounts)
      .where(eq(accounts.configId, configId))
      .limit(1);
    return rows[0];
  }

  /** Archive is reversible and immediately fences queued/running account work. */
  async archiveAccount(
    accountId: string,
    ownerUserId?: string,
  ): Promise<Record<string, unknown> | undefined> {
    return this.db.transaction(async (tx) => {
      const [claimed]: (typeof accounts.$inferSelect)[] = await tx
        .update(accounts)
        .set({
          enabled: 0,
          archivedAt: sql<number>`coalesce(${accounts.archivedAt}, ${nowEpochSql})`,
          updatedAt: nowEpochSql,
        })
        .where(
          and(
            eq(accounts.accountId, accountId),
            ownerUserId ? eq(accounts.ownerUserId, ownerUserId) : undefined,
          ),
        )
        .returning();
      if (!claimed) return undefined;
      await tx
        .update(historyJobs)
        .set({
          status: 'canceled',
          completionReason: 'operator',
          finishedAt: nowEpochSql,
          pausedAt: null,
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: nowEpochSql,
        })
        .where(
          and(
            eq(historyJobs.accountId, accountId),
            inArray(historyJobs.status, ['queued', 'running', 'paused', 'canceling']),
          ),
        );
      await tx
        .update(crawlCommands)
        .set({ status: 'expired', error: 'account archived', updatedAt: nowEpochSql })
        .where(
          and(eq(crawlCommands.accountId, accountId), inArray(crawlCommands.status, ['pending', 'running'])),
        );
      // Keep the lease/heartbeat until the collector observes enabled=0 and
      // drains the browser. Permanent deletion checks that lease before it
      // touches profile files.
      return claimed;
    });
  }

  /** Restore an archived account in a disabled state; the operator enables it explicitly. */
  async restoreAccount(
    accountId: string,
    ownerUserId?: string,
  ): Promise<Record<string, unknown> | undefined> {
    const [row]: { accountId: string }[] = await this.db
      .update(accounts)
      .set({ archivedAt: null, enabled: 0, updatedAt: nowEpochSql })
      .where(
        and(
          eq(accounts.accountId, accountId),
          ownerUserId ? eq(accounts.ownerUserId, ownerUserId) : undefined,
          isNotNull(accounts.archivedAt),
        ),
      )
      .returning({ accountId: accounts.accountId });
    return row ? this.getAccount(accountId, ownerUserId) : undefined;
  }

  /** Permanently remove an account and every account-scoped database record. */
  async purgeAccount(
    accountId: string,
    ownerUserId?: string,
    beforeDelete?: (account: typeof accounts.$inferSelect) => Promise<void>,
  ): Promise<AccountPurgeResult | undefined> {
    return this.db.transaction(async (tx) => {
      const [existing]: (typeof accounts.$inferSelect)[] = await tx
        .select()
        .from(accounts)
        .where(
          and(
            eq(accounts.accountId, accountId),
            ownerUserId ? eq(accounts.ownerUserId, ownerUserId) : undefined,
            isNotNull(accounts.archivedAt),
          ),
        )
        .limit(1)
        .for('update');
      if (!existing) return undefined;
      await beforeDelete?.(existing);
      const configId: string = existing.configId || accountId;
      const count = (result: { rowCount?: number | null }): number => Number(result.rowCount ?? 0);
      const deletedRuleHits: QueryResult<never> = await tx
        .delete(ruleHits)
        .where(eq(ruleHits.accountId, accountId))
        .execute();
      const deletedAlertEvents: QueryResult<never> = await tx
        .delete(alertEvents)
        .where(eq(alertEvents.accountId, accountId))
        .execute();
      const deletedAssets: QueryResult<never> = await tx
        .delete(messageAssets)
        .where(eq(messageAssets.accountId, accountId))
        .execute();
      const deletedMessages: QueryResult<never> = await tx
        .delete(messages)
        .where(eq(messages.accountId, accountId))
        .execute();
      const deletedMembers: QueryResult<never> = await tx
        .delete(groupMembers)
        .where(eq(groupMembers.accountId, accountId))
        .execute();
      const deletedHistoryJobs: QueryResult<never> = await tx
        .delete(historyJobs)
        .where(eq(historyJobs.accountId, accountId))
        .execute();
      const deletedCrawlSessions: QueryResult<never> = await tx
        .delete(crawlSessions)
        .where(eq(crawlSessions.accountId, accountId))
        .execute();
      const deletedCrawlCommands: QueryResult<never> = await tx
        .delete(crawlCommands)
        .where(eq(crawlCommands.accountId, accountId))
        .execute();
      const deletedUsers: QueryResult<never> = await tx
        .delete(users)
        .where(eq(users.accountId, accountId))
        .execute();
      const deletedGroups: QueryResult<never> = await tx
        .delete(groups)
        .where(eq(groups.accountId, accountId))
        .execute();
      await tx
        .delete(accountOnboardingSessions)
        .where(eq(accountOnboardingSessions.accountId, accountId))
        .execute();
      await tx
        .delete(accountLeases)
        .where(inArray(accountLeases.accountId, [accountId, configId]))
        .execute();
      await tx
        .delete(workerHeartbeats)
        .where(inArray(workerHeartbeats.workerKey, [accountId, configId]))
        .execute();
      // Notification rules are global. Remove only the deleted account from an
      // explicit account allow-list; group IDs are not account-qualified and
      // therefore cannot be safely rewritten here.
      await tx
        .update(monitorRules)
        .set({
          sourceAccounts: sql`coalesce((
            SELECT jsonb_agg(item.value)
            FROM jsonb_array_elements_text(${monitorRules.sourceAccounts}) AS item(value)
            WHERE item.value <> ${accountId}
          ), '[]'::jsonb)`,
          updatedAt: nowEpochSql,
        })
        .where(
          and(
            sql`${monitorRules.sourceAccounts} ? ${accountId}`,
            ownerUserId ? eq(monitorRules.ownerUserId, ownerUserId) : undefined,
          ),
        )
        .execute();
      await tx
        .delete(accounts)
        .where(
          and(
            eq(accounts.accountId, accountId),
            ownerUserId ? eq(accounts.ownerUserId, ownerUserId) : undefined,
          ),
        )
        .execute();
      return {
        accountId,
        deleted: {
          messages: count(deletedMessages),
          assets: count(deletedAssets),
          groups: count(deletedGroups),
          users: count(deletedUsers),
          members: count(deletedMembers),
          historyJobs: count(deletedHistoryJobs),
          crawlSessions: count(deletedCrawlSessions),
          crawlCommands: count(deletedCrawlCommands),
          alertEvents: count(deletedAlertEvents),
          ruleHits: count(deletedRuleHits),
        },
      };
    });
  }

  // ── Account leases (F1) ────────────────────────────────────────────────────
  // Exactly one collector worker may drive an account's browser profile at a
  // time. The lease key is the account's *immutable* configId (the account_id
  // column mutates after login — P0-3), so ownership survives the UID rename.
  // A worker that stops renewing (crash, SIGKILL, network partition) frees the
  // account after the TTL; a second process trying to start it just skips.

  async acquireAccountLease(leaseKey: string, owner: string, ttlSeconds: number): Promise<boolean> {
    const ttl: number = Math.max(0, Math.floor(ttlSeconds));
    const suspiciousLeaseSeconds: number = Math.max(900, ttl * 10);
    const rows: { accountId: string }[] = await this.db
      .insert(accountLeases)
      .values({
        accountId: leaseKey,
        owner,
        expiresAt: sql`${nowEpochSql} + ${ttl}`,
        acquiredAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: accountLeases.accountId,
        set: {
          owner: sql`excluded.owner`,
          expiresAt: sql`excluded.expires_at`,
          acquiredAt: sql`CASE WHEN ${accountLeases.owner} = excluded.owner THEN ${accountLeases.acquiredAt} ELSE excluded.acquired_at END`,
          updatedAt: sql`excluded.updated_at`,
        },
        // Steal only expired leases; re-acquiring your own lease is always allowed.
        setWhere: sql`
          ${accountLeases.expiresAt} <= ${nowEpochSql}
          OR ${accountLeases.owner} = ${owner}
          OR ${accountLeases.expiresAt} > ${nowEpochSql} + ${suspiciousLeaseSeconds}
        `,
      })
      .returning({ accountId: accountLeases.accountId });
    return rows.length > 0;
  }

  async renewAccountLease(leaseKey: string, owner: string, ttlSeconds: number): Promise<boolean> {
    const ttl: number = Math.max(0, Math.floor(ttlSeconds));
    const rows: { accountId: string }[] = await this.db
      .update(accountLeases)
      .set({ expiresAt: sql`${nowEpochSql} + ${ttl}`, updatedAt: nowEpochSql })
      .where(and(eq(accountLeases.accountId, leaseKey), eq(accountLeases.owner, owner)))
      .returning({ accountId: accountLeases.accountId });
    return rows.length > 0;
  }

  async releaseAccountLease(leaseKey: string, owner: string): Promise<void> {
    await this.db
      .delete(accountLeases)
      .where(and(eq(accountLeases.accountId, leaseKey), eq(accountLeases.owner, owner)))
      .execute();
  }

  async listAccountLeases(keys?: string[]): Promise<
    Array<{
      leaseKey: string;
      owner: string;
      expiresAt: number;
      acquiredAt: number;
      updatedAt: number;
    }>
  > {
    if (keys?.length === 0) return [];
    const rows: {
      leaseKey: string;
      owner: string;
      expiresAt: number;
      acquiredAt: number;
      updatedAt: number;
    }[] = await this.db
      .select({
        leaseKey: accountLeases.accountId,
        owner: accountLeases.owner,
        expiresAt: accountLeases.expiresAt,
        acquiredAt: accountLeases.acquiredAt,
        updatedAt: accountLeases.updatedAt,
      })
      .from(accountLeases)
      .where(keys ? inArray(accountLeases.accountId, keys) : undefined)
      .orderBy(asc(accountLeases.accountId))
      .execute();
    return rows.map((row) => ({
      leaseKey: String(row.leaseKey),
      owner: String(row.owner),
      expiresAt: Number(row.expiresAt || 0),
      acquiredAt: Number(row.acquiredAt || 0),
      updatedAt: Number(row.updatedAt || 0),
    }));
  }

  async renameAccount(oldId: string, newId: string): Promise<void> {
    if (oldId === newId) return;
    await this.db.transaction(async (tx) => {
      const [source]: { ownerUserId: string }[] = await tx
        .select({ ownerUserId: accounts.ownerUserId })
        .from(accounts)
        .where(eq(accounts.accountId, oldId))
        .limit(1)
        .for('update');
      if (!source) throw new Error(`account ${oldId} does not exist`);
      const [conflict]: { accountId: string }[] = await tx
        .select({ accountId: accounts.accountId })
        .from(accounts)
        .where(eq(accounts.accountId, newId))
        .limit(1)
        .for('update');
      if (conflict) throw new Error(`account ${newId} already exists`);

      // account_id is the root key for the relational account graph. Database
      // ON UPDATE CASCADE constraints move groups, messages, jobs, members,
      // alerts, embeddings and onboarding references atomically.
      await tx
        .update(accounts)
        .set({ accountId: newId, updatedAt: nowEpochSql })
        .where(eq(accounts.accountId, oldId))
        .execute();

      // Monitoring rule account filters are JSON arrays rather than relational
      // foreign keys. Replace the old ID, preserve order, and deduplicate if a
      // rule already contained the resolved UID.
      await tx
        .update(monitorRules)
        .set({
          sourceAccounts: sql`coalesce((
          SELECT jsonb_agg(replaced ORDER BY first_ordinality)
          FROM (
            SELECT replaced, min(ordinality) AS first_ordinality
            FROM (
              SELECT
                CASE WHEN item.value = ${oldId} THEN ${newId} ELSE item.value END AS replaced,
                item.ordinality
              FROM jsonb_array_elements_text(${monitorRules.sourceAccounts})
                WITH ORDINALITY AS item(value, ordinality)
            ) rewritten
            GROUP BY replaced
          ) deduplicated
        ), '[]'::jsonb)`,
          updatedAt: nowEpochSql,
        })
        .where(
          and(
            eq(monitorRules.ownerUserId, source.ownerUserId),
            sql`${monitorRules.sourceAccounts} ? ${oldId}`,
          ),
        )
        .execute();
    });
  }
}
