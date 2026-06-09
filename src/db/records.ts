import { and, asc, desc, eq, gt, gte, inArray, isNull, like, lt, lte, notExists, or, sql, type SQL } from 'drizzle-orm';
import { classifyMessage } from '../message-classifier.js';
import { compareMessageId } from '../utils/message-id.js';
import {
  accounts,
  crawlSessions,
  groupMembers,
  groups,
  historyJobs,
  messageAssets,
  messages,
  proxyCache,
  userProfiles,
  users,
} from '../schema.js';
import { ChatDatabaseBase } from './base.js';
import {
  mapCrawlSessionRow,
  mapHistoryJobRow,
  USER_PROFILE_FIELDS,
  type CachedAsset,
  type CrawlSessionRecord,
  type GapRecord,
  type GroupRealtimeState,
  type HistoryJobRecord,
  type HistoryJobStatus,
  type MessageContextQuery,
  type MessageQuery,
  type MessageWindowQuery,
  type StoredAccount,
  type StoredAsset,
  type StoredMessage,
  type StoredUser,
  type StoredUserProfile,
} from './types.js';

const nowEpochSql = sql<number>`extract(epoch from now())::int`;

export class ChatDatabaseRecords extends ChatDatabaseBase {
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
      .leftJoin(messages, eq(messages.accountId, accounts.accountId))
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

  async upsertUser(user: StoredUser): Promise<void> {
    await this.db
      .insert(users)
      .values({
        accountId: user.accountId,
        uid: user.uid,
        screenName: user.screenName ?? null,
        profileUrl: user.profileUrl ?? null,
        avatarUrl: user.avatarUrl ?? null,
        rawJson: JSON.stringify(user.rawJson),
        updatedAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: [users.accountId, users.uid],
        set: {
          screenName: sql`coalesce(excluded.screen_name, users.screen_name)`,
          profileUrl: sql`coalesce(excluded.profile_url, users.profile_url)`,
          avatarUrl: sql`coalesce(excluded.avatar_url, users.avatar_url)`,
          rawJson: sql`excluded.raw_json`,
          updatedAt: nowEpochSql,
        },
      })
      .execute();
  }

  async upsertMessage(message: StoredMessage): Promise<boolean> {
    const classification = classifyMessage(message);
    const isSystem = message.isSystem ?? classification.isSystem;
    const messageKind = message.messageKind ?? classification.messageKind;
    const result = await this.db
      .insert(messages)
      .values({
        accountId: message.accountId,
        groupId: message.groupId,
        messageId: message.messageId,
        messageTime: message.messageTime ?? null,
        senderUid: message.senderUid ?? null,
        senderName: message.senderName ?? null,
        content: message.content ?? null,
        messageType: message.messageType ?? null,
        subType: message.subType ?? null,
        mediaType: message.mediaType ?? null,
        recallStatus: message.recallStatus ?? null,
        isSystem: isSystem ? 1 : 0,
        messageKind,
        rawJson: JSON.stringify(message.rawJson),
        insertedAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: [messages.accountId, messages.groupId, messages.messageId],
        set: {
          messageTime: sql`excluded.message_time`,
          senderUid: sql`excluded.sender_uid`,
          senderName: sql`excluded.sender_name`,
          content: sql`excluded.content`,
          messageType: sql`excluded.message_type`,
          subType: sql`excluded.sub_type`,
          mediaType: sql`excluded.media_type`,
          recallStatus: sql`excluded.recall_status`,
          isSystem: sql`excluded.is_system`,
          messageKind: sql`excluded.message_kind`,
          rawJson: sql`excluded.raw_json`,
          updatedAt: nowEpochSql,
        },
        setWhere: sql`
          ${messages.messageTime} IS DISTINCT FROM excluded.message_time
          OR ${messages.senderUid} IS DISTINCT FROM excluded.sender_uid
          OR ${messages.senderName} IS DISTINCT FROM excluded.sender_name
          OR ${messages.content} IS DISTINCT FROM excluded.content
          OR ${messages.messageType} IS DISTINCT FROM excluded.message_type
          OR ${messages.subType} IS DISTINCT FROM excluded.sub_type
          OR ${messages.mediaType} IS DISTINCT FROM excluded.media_type
          OR ${messages.recallStatus} IS DISTINCT FROM excluded.recall_status
          OR ${messages.isSystem} IS DISTINCT FROM excluded.is_system
          OR ${messages.messageKind} IS DISTINCT FROM excluded.message_kind
          OR ${messages.rawJson} IS DISTINCT FROM excluded.raw_json
        `,
      })
      .execute();

    return Number(result.rowCount ?? 0) > 0;
  }

  async listBrokenFidAssets(): Promise<Array<{ accountId: string; groupId: string; messageId: string; assetKey: string }>> {
    return this.db
      .select({
        accountId: messageAssets.accountId,
        groupId: messageAssets.groupId,
        messageId: messageAssets.messageId,
        assetKey: messageAssets.assetKey,
      })
      .from(messageAssets)
      .where(and(eq(messageAssets.assetType, 'fid'), or(isNull(messageAssets.url), eq(messageAssets.url, ''))))
      .orderBy(desc(messageAssets.messageId))
      .execute();
  }

  async getCachedAsset(cacheKey: string): Promise<CachedAsset | undefined> {
    const now = Math.floor(Date.now() / 1000);
    const row = await this.first(this.db
      .select({ contentType: proxyCache.contentType, data: proxyCache.data, expiresAt: proxyCache.expiresAt })
      .from(proxyCache)
      .where(and(eq(proxyCache.cacheKey, cacheKey), gt(proxyCache.expiresAt, now)))
      .limit(1));
    if (!row) return undefined;
    return { contentType: row.contentType, data: row.data as Buffer, expiresAt: row.expiresAt * 1000 };
  }

  async setCachedAsset(cacheKey: string, entry: CachedAsset): Promise<void> {
    await this.db
      .insert(proxyCache)
      .values({
        cacheKey,
        contentType: entry.contentType,
        data: entry.data,
        expiresAt: Math.floor(entry.expiresAt / 1000),
      })
      .onConflictDoUpdate({
        target: proxyCache.cacheKey,
        set: {
          contentType: sql`excluded.content_type`,
          data: sql`excluded.data`,
          expiresAt: sql`excluded.expires_at`,
        },
      })
      .execute();
  }

  async evictExpiredCachedAssets(): Promise<number> {
    const now = Math.floor(Date.now() / 1000);
    const result = await this.db.delete(proxyCache).where(lte(proxyCache.expiresAt, now)).execute();
    return Number(result.rowCount || 0);
  }

  async upsertUserProfile(profile: StoredUserProfile): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    await this.db
      .insert(userProfiles)
      .values({
        uid: profile.uid,
        screenName: profile.screenName ?? null,
        gender: profile.gender ?? null,
        birthday: profile.birthday ?? null,
        location: profile.location ?? null,
        education: profile.education ?? null,
        workExperience: profile.workExperience ?? null,
        sunshineCredit: profile.sunshineCredit ?? null,
        registeredAt: profile.registeredAt ?? null,
        statusesCount: profile.statusesCount ?? null,
        friendsCount: profile.friendsCount ?? null,
        followersCount: profile.followersCount ?? null,
        description: profile.description ?? null,
        profileUrl: profile.profileUrl ?? null,
        avatarUrl: profile.avatarUrl ?? null,
        avatarHdUrl: profile.avatarHdUrl ?? null,
        weiboLevel: profile.weiboLevel ?? null,
        memberLevel: profile.memberLevel ?? null,
        verified: (profile.verified ?? null) as unknown as number,
        verifiedType: profile.verifiedType ?? null,
        verifiedReason: profile.verifiedReason ?? null,
        rawJson: profile.rawJson == null ? null : JSON.stringify(profile.rawJson),
        scrapedAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: userProfiles.uid,
        set: {
          screenName: sql`coalesce(excluded.screen_name, user_profiles.screen_name)`,
          gender: sql`coalesce(excluded.gender, user_profiles.gender)`,
          birthday: sql`coalesce(excluded.birthday, user_profiles.birthday)`,
          location: sql`coalesce(excluded.location, user_profiles.location)`,
          education: sql`coalesce(excluded.education, user_profiles.education)`,
          workExperience: sql`coalesce(excluded.work_experience, user_profiles.work_experience)`,
          sunshineCredit: sql`coalesce(excluded.sunshine_credit, user_profiles.sunshine_credit)`,
          registeredAt: sql`coalesce(excluded.registered_at, user_profiles.registered_at)`,
          statusesCount: sql`coalesce(excluded.statuses_count, user_profiles.statuses_count)`,
          friendsCount: sql`coalesce(excluded.friends_count, user_profiles.friends_count)`,
          followersCount: sql`coalesce(excluded.followers_count, user_profiles.followers_count)`,
          description: sql`coalesce(excluded.description, user_profiles.description)`,
          profileUrl: sql`coalesce(excluded.profile_url, user_profiles.profile_url)`,
          avatarUrl: sql`coalesce(excluded.avatar_url, user_profiles.avatar_url)`,
          avatarHdUrl: sql`coalesce(excluded.avatar_hd_url, user_profiles.avatar_hd_url)`,
          weiboLevel: sql`coalesce(excluded.weibo_level, user_profiles.weibo_level)`,
          memberLevel: sql`coalesce(excluded.member_level, user_profiles.member_level)`,
          verified: sql`coalesce(excluded.verified, user_profiles.verified)`,
          verifiedType: sql`coalesce(excluded.verified_type, user_profiles.verified_type)`,
          verifiedReason: sql`coalesce(excluded.verified_reason, user_profiles.verified_reason)`,
          rawJson: sql`coalesce(excluded.raw_json, user_profiles.raw_json)`,
          scrapedAt: sql`excluded.scraped_at`,
          updatedAt: sql`excluded.updated_at`,
        },
      })
      .execute();
  }

  async getUserProfile(uid: string): Promise<Record<string, unknown> | undefined> {
    return this.first(this.db
      .select({ ...USER_PROFILE_FIELDS, updatedAt: userProfiles.updatedAt })
      .from(userProfiles)
      .where(eq(userProfiles.uid, uid))
      .limit(1));
  }

  async countUserProfiles(options: { groupId?: string; accountId?: string } = {}): Promise<number> {
    const { groupId, accountId } = options;
    if (groupId && accountId) {
      const row = await this.first(this.db
        .select({ cnt: sql<number>`count(*)` })
        .from(groupMembers)
        .innerJoin(userProfiles, eq(userProfiles.uid, groupMembers.uid))
        .where(and(eq(groupMembers.accountId, accountId), eq(groupMembers.groupId, groupId)))
        .limit(1));
      return Number(row?.cnt ?? 0);
    }
    const row = await this.first(this.db.select({ cnt: sql<number>`count(*)` }).from(userProfiles).limit(1));
    return Number(row?.cnt ?? 0);
  }

  async listUserProfiles(options: { groupId?: string; accountId?: string; limit?: number; offset?: number } = {}): Promise<Array<Record<string, unknown>>> {
    const { groupId, accountId, limit = 200, offset = 0 } = options;
    if (groupId && accountId) {
      return this.db
        .select(USER_PROFILE_FIELDS)
        .from(groupMembers)
        .innerJoin(userProfiles, eq(userProfiles.uid, groupMembers.uid))
        .where(and(eq(groupMembers.accountId, accountId), eq(groupMembers.groupId, groupId)))
        .orderBy(desc(groupMembers.lastSeenAt))
        .limit(limit)
        .offset(offset)
        .execute();
    }
    return this.db
      .select(USER_PROFILE_FIELDS)
      .from(userProfiles)
      .orderBy(desc(userProfiles.updatedAt))
      .limit(limit)
      .offset(offset)
      .execute();
  }

  async upsertGroupMember(accountId: string, groupId: string, uid: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    await this.db
      .insert(groupMembers)
      .values({ accountId, groupId, uid, firstSeenAt: now, lastSeenAt: now })
      .onConflictDoUpdate({
        target: [groupMembers.accountId, groupMembers.groupId, groupMembers.uid],
        set: { lastSeenAt: sql`excluded.last_seen_at` },
      })
      .execute();
  }

  async getGroupMemberCount(accountId: string, groupId: string): Promise<number> {
    const row = await this.first(this.db
      .select({ cnt: sql<number>`count(*)` })
      .from(groupMembers)
      .where(and(eq(groupMembers.accountId, accountId), eq(groupMembers.groupId, groupId)))
      .limit(1));
    return Number(row?.cnt ?? 0);
  }

  async listGroupMemberUids(accountId: string, groupId: string): Promise<string[]> {
    const rows = await this.db
      .select({ uid: groupMembers.uid })
      .from(groupMembers)
      .where(and(eq(groupMembers.accountId, accountId), eq(groupMembers.groupId, groupId)))
      .orderBy(desc(groupMembers.lastSeenAt))
      .execute();
    return rows.map((r) => r.uid);
  }

  async listUidsNeedingProfileScrape(accountId: string, groupId: string, staleBefore: number): Promise<string[]> {
    const staleTs = Math.floor(staleBefore / 1000);
    const rows = await this.db
      .select({ uid: groupMembers.uid })
      .from(groupMembers)
      .leftJoin(userProfiles, eq(userProfiles.uid, groupMembers.uid))
      .where(
        and(
          eq(groupMembers.accountId, accountId),
          eq(groupMembers.groupId, groupId),
          or(isNull(userProfiles.uid), isNull(userProfiles.rawJson), lt(userProfiles.scrapedAt, staleTs)),
        ),
      )
      .orderBy(desc(groupMembers.lastSeenAt))
      .execute();
    return rows.map((r) => r.uid);
  }

  async upsertAsset(asset: StoredAsset): Promise<void> {
    await this.db
      .insert(messageAssets)
      .values({
        accountId: asset.accountId,
        groupId: asset.groupId,
        messageId: asset.messageId,
        assetType: asset.assetType,
        assetKey: asset.assetKey,
        url: asset.url ?? null,
        title: asset.title ?? null,
        rawJson: asset.rawJson == null ? null : JSON.stringify(asset.rawJson),
        updatedAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: [messageAssets.accountId, messageAssets.groupId, messageAssets.messageId, messageAssets.assetType, messageAssets.assetKey],
        set: {
          url: sql`coalesce(excluded.url, message_assets.url)`,
          title: sql`coalesce(excluded.title, message_assets.title)`,
          rawJson: sql`coalesce(excluded.raw_json, message_assets.raw_json)`,
          updatedAt: nowEpochSql,
        },
      })
      .execute();
  }

  async latestSession(accountId: string, groupId: string): Promise<CrawlSessionRecord | undefined> {
    const row = await this.first(this.db
      .select()
      .from(crawlSessions)
      .where(and(eq(crawlSessions.accountId, accountId), eq(crawlSessions.groupId, groupId)))
      .orderBy(desc(crawlSessions.createdAt), desc(crawlSessions.id))
      .limit(1));
    return mapCrawlSessionRow(row as unknown as Record<string, unknown> | undefined);
  }

  async newestMessageId(accountId: string, groupId: string): Promise<string | undefined> {
    const row = await this.first(this.db
      .select({ messageId: messages.messageId })
      .from(messages)
      .where(and(eq(messages.accountId, accountId), eq(messages.groupId, groupId), eq(messages.isDeleted, 0)))
      .orderBy(desc(messages.messageTime), sql`${this.messageIdOrderExpr(messages.messageId)} DESC`)
      .limit(1));
    return row?.messageId;
  }

  async updateState(accountId: string, groupId: string, patch: { newestMid?: string; oldestMid?: string; lastHistoryAt?: number; lastPollAt?: number }): Promise<void> {
    const session = await this.latestSession(accountId, groupId);
    if (!session) return;
    const now = Math.floor(Date.now() / 1000);

    const sessionOldest =
      patch.oldestMid != null && compareMessageId(patch.oldestMid, session.sessionOldest) < 0
        ? patch.oldestMid
        : undefined;

    if (sessionOldest == null && patch.lastHistoryAt == null && patch.lastPollAt == null) return;

    await this.db
      .update(crawlSessions)
      .set({
        ...(sessionOldest != null ? { sessionOldest } : {}),
        ...(patch.lastHistoryAt != null ? { lastHistoryAt: patch.lastHistoryAt } : {}),
        ...(patch.lastPollAt != null ? { lastPollAt: patch.lastPollAt } : {}),
        updatedAt: now,
      })
      .where(eq(crawlSessions.id, session.id))
      .execute();
  }

  async getState(accountId: string, groupId: string): Promise<{ newestMid?: string; oldestMid?: string; lastPollAt?: number; lastHistoryAt?: number }> {
    const session = await this.latestSession(accountId, groupId);
    if (!session) return {};
    return {
      newestMid: session.sessionNewest,
      oldestMid: session.sessionOldest,
      lastPollAt: session.lastPollAt,
      lastHistoryAt: session.lastHistoryAt,
    };
  }

  async sealGap(sessionId: number): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    await this.db
      .update(crawlSessions)
      .set({ gapFilledAt: now, updatedAt: now })
      .where(eq(crawlSessions.id, sessionId))
      .execute();
  }

  async pruneOldSessions(accountId: string, groupId: string, keepCount = 10): Promise<void> {
    const sessions = await this.listSessions(accountId, groupId);
    if (sessions.length <= keepCount) return;
    const candidates = sessions.slice(0, sessions.length - keepCount);
    for (const s of candidates) {
      if (s.gapFilledAt != null) {
        await this.db.delete(crawlSessions).where(eq(crawlSessions.id, s.id)).execute();
      }
    }
  }

  async getActiveHistoryJob(accountId: string, groupId: string): Promise<HistoryJobRecord | undefined> {
    const row = await this.first(this.db
      .select()
      .from(historyJobs)
      .where(
        and(
          eq(historyJobs.accountId, accountId),
          eq(historyJobs.groupId, groupId),
          inArray(historyJobs.status, ['queued', 'running']),
        ),
      )
      .orderBy(desc(historyJobs.createdAt), desc(historyJobs.id))
      .limit(1));
    return mapHistoryJobRow(row as unknown as Record<string, unknown> | undefined);
  }

  async enqueueHistoryJob(accountId: string, groupId: string, requestCount: number, requestedPages = 1): Promise<HistoryJobRecord> {
    const now = Math.floor(Date.now() / 1000);
    const existing = await this.getActiveHistoryJob(accountId, groupId);
    if (existing) return existing;

    const cursorMid = (await this.oldestMessageId(accountId, groupId)) || '0';
    const [inserted] = await this.db
      .insert(historyJobs)
      .values({
        accountId,
        groupId,
        status: 'queued',
        requestCount,
        requestedPages,
        fetchedCount: 0,
        savedCount: 0,
        exhausted: 0,
        cursorMid,
        error: null,
        createdAt: now,
        startedAt: null,
        finishedAt: null,
        updatedAt: now,
      })
      .returning({ id: historyJobs.id });

    return await this.getHistoryJob(Number(inserted.id)) as HistoryJobRecord;
  }

  async claimNextHistoryJob(accountId: string): Promise<HistoryJobRecord | undefined> {
    const now = Math.floor(Date.now() / 1000);
    const result = await this.db.execute(sql`
      UPDATE history_jobs
      SET
        status = 'running',
        started_at = coalesce(started_at, ${now}),
        finished_at = NULL,
        error = NULL,
        updated_at = ${now}
      WHERE id = (
        SELECT id
        FROM history_jobs
        WHERE account_id = ${accountId}
          AND status = 'queued'
        ORDER BY
          CASE WHEN job_kind = 'catchup' THEN 0 ELSE 1 END,
          created_at ASC,
          id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      RETURNING id
    `);
    const jobId = (result.rows[0] as { id?: number } | undefined)?.id;
    return jobId != null ? await this.getHistoryJob(Number(jobId)) : undefined;
  }

  async completeHistoryJob(
    id: number,
    patch: { fetchedCount: number; savedCount: number; exhausted: boolean; cursorMid?: string; error?: string },
  ): Promise<HistoryJobRecord | undefined> {
    const now = Math.floor(Date.now() / 1000);
    const status = patch.error ? 'failed' : 'succeeded';
    await this.db
      .update(historyJobs)
      .set({
        status,
        fetchedCount: patch.fetchedCount,
        savedCount: patch.savedCount,
        exhausted: patch.exhausted ? 1 : 0,
        cursorMid: patch.cursorMid ?? null,
        error: patch.error ?? null,
        finishedAt: now,
        updatedAt: now,
      })
      .where(eq(historyJobs.id, id))
      .execute();
    return this.getHistoryJob(id);
  }

  async failHistoryJob(id: number, error: string): Promise<HistoryJobRecord | undefined> {
    const now = Math.floor(Date.now() / 1000);
    await this.db
      .update(historyJobs)
      .set({ status: 'failed', error, finishedAt: now, updatedAt: now })
      .where(eq(historyJobs.id, id))
      .execute();
    return this.getHistoryJob(id);
  }

  async getHistoryJob(id: number): Promise<HistoryJobRecord | undefined> {
    const row = await this.first(this.db
      .select()
      .from(historyJobs)
      .where(eq(historyJobs.id, id))
      .limit(1));
    return mapHistoryJobRow(row as unknown as Record<string, unknown> | undefined);
  }

  async listRecentHistoryJobs(sinceUpdatedAt?: number): Promise<HistoryJobRecord[]> {
    const rows = await this.db
      .select()
      .from(historyJobs)
      .where(gt(historyJobs.updatedAt, sinceUpdatedAt ?? 0))
      .orderBy(asc(historyJobs.updatedAt), asc(historyJobs.id))
      .execute();
    return rows
      .map((row) => mapHistoryJobRow(row as unknown as Record<string, unknown>))
      .filter((row): row is HistoryJobRecord => Boolean(row));
  }

  async updateHistoryJobCursor(id: number, cursorMid: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    await this.db
      .update(historyJobs)
      .set({ cursorMid, updatedAt: now })
      .where(eq(historyJobs.id, id))
      .execute();
  }

  async resetRunningJobs(accountId: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    await this.db
      .update(historyJobs)
      .set({ status: 'queued', startedAt: null, updatedAt: now })
      .where(and(eq(historyJobs.accountId, accountId), eq(historyJobs.status, 'running')))
      .execute();
  }

  async createSession(accountId: string, groupId: string, sessionNewest: string, sessionOldest: string): Promise<CrawlSessionRecord> {
    const now = Math.floor(Date.now() / 1000);
    const prev = await this.latestSession(accountId, groupId);
    const gapFilledAt = (!prev || compareMessageId(sessionOldest, prev.sessionNewest) <= 0) ? now : null;

    const [inserted] = await this.db
      .insert(crawlSessions)
      .values({ accountId, groupId, sessionNewest, sessionOldest, gapFilledAt, createdAt: now, updatedAt: now })
      .returning({ id: crawlSessions.id });
    const row = await this.first(this.db
      .select()
      .from(crawlSessions)
      .where(eq(crawlSessions.id, Number(inserted.id)))
      .limit(1));
    const session = mapCrawlSessionRow(row as unknown as Record<string, unknown>) as CrawlSessionRecord;
    await this.pruneOldSessions(accountId, groupId);
    return session;
  }

  async updateSessionOldest(sessionId: number, sessionOldest: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    await this.db
      .update(crawlSessions)
      .set({ sessionOldest, updatedAt: now })
      .where(eq(crawlSessions.id, sessionId))
      .execute();
  }

  async listSessions(accountId: string, groupId: string): Promise<CrawlSessionRecord[]> {
    const rows = await this.db
      .select()
      .from(crawlSessions)
      .where(and(eq(crawlSessions.accountId, accountId), eq(crawlSessions.groupId, groupId)))
      .orderBy(asc(crawlSessions.createdAt), asc(crawlSessions.id))
      .execute();
    return rows
      .map((row) => mapCrawlSessionRow(row as unknown as Record<string, unknown>))
      .filter((row): row is CrawlSessionRecord => Boolean(row));
  }

  async findGaps(accountId: string, groupId: string): Promise<GapRecord[]> {
    const sessions = await this.listSessions(accountId, groupId);
    const gaps: GapRecord[] = [];
    for (let i = 1; i < sessions.length; i++) {
      if (sessions[i].gapFilledAt == null) {
        gaps.push({
          sessionId: sessions[i].id,
          cursorMid: sessions[i].sessionOldest,
          targetMid: sessions[i - 1].sessionNewest,
        });
      }
    }
    return gaps;
  }

  async enqueueCatchupJob(opts: {
    accountId: string;
    groupId: string;
    cursorMid: string;
    targetMid: string;
    sessionId: number;
    requestCount: number;
  }): Promise<HistoryJobRecord> {
    const existing = await this.getActiveCatchupJobForSession(opts.sessionId);
    if (existing) return existing;

    const now = Math.floor(Date.now() / 1000);
    const [inserted] = await this.db
      .insert(historyJobs)
      .values({
        accountId: opts.accountId,
        groupId: opts.groupId,
        status: 'queued',
        jobKind: 'catchup',
        requestCount: opts.requestCount,
        requestedPages: 0,
        fetchedCount: 0,
        savedCount: 0,
        exhausted: 0,
        cursorMid: opts.cursorMid,
        targetMid: opts.targetMid,
        sessionId: opts.sessionId,
        error: null,
        createdAt: now,
        startedAt: null,
        finishedAt: null,
        updatedAt: now,
      })
      .returning({ id: historyJobs.id });
    return await this.getHistoryJob(Number(inserted.id)) as HistoryJobRecord;
  }

  async getActiveCatchupJobForSession(sessionId: number): Promise<HistoryJobRecord | undefined> {
    const row = await this.first(this.db
      .select()
      .from(historyJobs)
      .where(
        and(
          eq(historyJobs.sessionId, sessionId),
          inArray(historyJobs.status, ['queued', 'running']),
        ),
      )
      .limit(1));
    return mapHistoryJobRow(row as unknown as Record<string, unknown> | undefined);
  }

  async exportMessages(opts: {
    accountId: string;
    groupId: string;
    from?: number;
    to?: number;
  }): Promise<Array<{ messageId: string; messageTime: number | null; senderUid: string | null; senderName: string | null; content: string | null; messageKind: string }>> {
    const conditions: (SQL<unknown> | undefined)[] = [
      eq(messages.isDeleted, 0),
      eq(messages.accountId, opts.accountId),
      eq(messages.groupId, opts.groupId),
    ];
    if (opts.from != null) conditions.push(gte(messages.messageTime, opts.from));
    if (opts.to != null) conditions.push(lte(messages.messageTime, opts.to));
    const rows = await this.db
      .select({
        messageId: messages.messageId,
        messageTime: messages.messageTime,
        senderUid: messages.senderUid,
        senderName: sql<string | null>`coalesce(${messages.senderName}, ${users.screenName})`,
        content: messages.content,
        messageKind: messages.messageKind,
      })
      .from(messages)
      .leftJoin(users, and(eq(users.accountId, messages.accountId), eq(users.uid, messages.senderUid)))
      .where(and(...conditions))
      .orderBy(asc(messages.messageTime), sql`${this.messageIdOrderExpr(messages.messageId)} ASC`)
      .execute();
    return rows.map((row) => ({
      messageId: String(row.messageId),
      messageTime: row.messageTime != null ? Number(row.messageTime) : null,
      senderUid: row.senderUid != null ? String(row.senderUid) : null,
      senderName: row.senderName != null ? String(row.senderName) : null,
      content: row.content != null ? String(row.content) : null,
      messageKind: String(row.messageKind),
    }));
  }

  async findFirstMessageInRange(accountId: string, groupId: string, fromTs: number, toTs: number): Promise<string | undefined> {
    const row = await this.first(this.db
      .select({ messageId: messages.messageId })
      .from(messages)
      .where(and(
        eq(messages.accountId, accountId),
        eq(messages.groupId, groupId),
        eq(messages.isDeleted, 0),
        gte(messages.messageTime, fromTs),
        lte(messages.messageTime, toTs),
      ))
      .orderBy(asc(messages.messageTime), sql`${this.messageIdOrderExpr(messages.messageId)} ASC`)
      .limit(1));
    return row?.messageId;
  }

  async getKeywordTimeSeries(
    keyword: string,
    period: 'daily' | 'weekly' | 'monthly',
    accountId?: string,
    groupId?: string,
  ): Promise<Array<{ label: string; count: number }>> {
    const bucket = period === 'daily'
      ? sql<string>`to_char(to_timestamp(${messages.messageTime}), 'YYYY-MM-DD')`
      : period === 'weekly'
        ? sql<string>`to_char(to_timestamp(${messages.messageTime}), 'IYYY-"W"IW')`
        : sql<string>`to_char(to_timestamp(${messages.messageTime}), 'YYYY-MM')`;
    const cnt = sql<number>`count(*)`;
    const pattern = `%${keyword.replace(/[%_\\]/g, '\\$&')}%`;
    const conditions: (SQL<unknown> | undefined)[] = [
      eq(messages.isDeleted, 0),
      sql`${messages.content} LIKE ${pattern} ESCAPE '\\'`,
    ];
    if (accountId) conditions.push(eq(messages.accountId, accountId));
    if (groupId) conditions.push(eq(messages.groupId, groupId));
    const rows = await this.db
      .select({ label: bucket, count: cnt })
      .from(messages)
      .where(and(...conditions))
      .groupBy(bucket)
      .orderBy(asc(bucket))
      .execute();
    return rows
      .filter((row) => row.label !== null)
      .map((row) => ({ label: String(row.label), count: Number(row.count) }));
  }

  async listHistoryJobsAdmin(opts: {
    accountId?: string;
    status?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ jobs: Array<HistoryJobRecord & { groupName?: string; accountLabel?: string }>; total: number }> {
    const lim = Math.min(opts.limit ?? 50, 200);
    const off = opts.offset ?? 0;
    const conditions: (SQL<unknown> | undefined)[] = [];
    if (opts.accountId) conditions.push(eq(historyJobs.accountId, opts.accountId));
    if (opts.status && opts.status !== 'all') conditions.push(eq(historyJobs.status, opts.status as HistoryJobStatus));
    const where = conditions.length ? and(...conditions) : undefined;
    const cnt = sql<number>`count(*)`;
    const totalRow = await this.first(this.db.select({ cnt }).from(historyJobs).where(where).limit(1));
    const total = Number(totalRow?.cnt ?? 0);
    const rows = await this.db
      .select({
        id: historyJobs.id,
        accountId: historyJobs.accountId,
        groupId: historyJobs.groupId,
        status: historyJobs.status,
        jobKind: historyJobs.jobKind,
        requestCount: historyJobs.requestCount,
        requestedPages: historyJobs.requestedPages,
        fetchedCount: historyJobs.fetchedCount,
        savedCount: historyJobs.savedCount,
        exhausted: historyJobs.exhausted,
        cursorMid: historyJobs.cursorMid,
        targetMid: historyJobs.targetMid,
        sessionId: historyJobs.sessionId,
        error: historyJobs.error,
        createdAt: historyJobs.createdAt,
        startedAt: historyJobs.startedAt,
        finishedAt: historyJobs.finishedAt,
        updatedAt: historyJobs.updatedAt,
        groupName: groups.name,
        accountLabel: sql<string | null>`coalesce(${accounts.screenName}, ${accounts.label}, ${historyJobs.accountId})`,
      })
      .from(historyJobs)
      .leftJoin(groups, and(eq(groups.accountId, historyJobs.accountId), eq(groups.groupId, historyJobs.groupId)))
      .leftJoin(accounts, eq(accounts.accountId, historyJobs.accountId))
      .where(where)
      .orderBy(desc(historyJobs.createdAt), desc(historyJobs.id))
      .limit(lim)
      .offset(off)
      .execute();
    const jobs = rows
      .map((row) => {
        const base = mapHistoryJobRow(row as unknown as Record<string, unknown>);
        if (!base) return null;
        return {
          ...base,
          groupName: (row as { groupName?: string | null }).groupName ?? undefined,
          accountLabel: (row as { accountLabel?: string | null }).accountLabel ?? undefined,
        };
      })
      .filter((j): j is NonNullable<typeof j> => j !== null);
    return { jobs, total };
  }

  async getMessageTimeSeries(
    period: 'daily' | 'weekly' | 'monthly',
    accountId?: string,
    groupId?: string,
  ): Promise<Array<{ label: string; count: number }>> {
    const bucket = period === 'daily'
      ? sql<string>`to_char(to_timestamp(${messages.messageTime}), 'YYYY-MM-DD')`
      : period === 'weekly'
        ? sql<string>`to_char(to_timestamp(${messages.messageTime}), 'IYYY-"W"IW')`
        : sql<string>`to_char(to_timestamp(${messages.messageTime}), 'YYYY-MM')`;
    const cnt = sql<number>`count(*)`;
    const conditions: (SQL<unknown> | undefined)[] = [eq(messages.isDeleted, 0)];
    if (accountId) conditions.push(eq(messages.accountId, accountId));
    if (groupId) conditions.push(eq(messages.groupId, groupId));
    const rows = await this.db
      .select({ label: bucket, count: cnt })
      .from(messages)
      .where(and(...conditions))
      .groupBy(bucket)
      .orderBy(asc(bucket))
      .execute();
    return rows
      .filter((row) => row.label !== null)
      .map((row) => ({ label: String(row.label), count: Number(row.count) }));
  }

  async getAdminStats(): Promise<{ trackedGroups: number; totalMessages: number; scrapedUsers: number; totalMembers: number }> {
    const cnt = sql<number>`count(*)`;
    const trackedGroups = await this.first(this.db.select({ cnt }).from(groups).where(eq(groups.tracked, 1)).limit(1));
    const totalMessages = await this.first(this.db.select({ cnt }).from(messages).where(eq(messages.isDeleted, 0)).limit(1));
    const scrapedUsers = await this.first(this.db.select({ cnt }).from(userProfiles).limit(1));
    const totalMembers = await this.first(this.db.select({ cnt }).from(groupMembers).limit(1));
    return {
      trackedGroups: Number(trackedGroups?.cnt ?? 0),
      totalMessages: Number(totalMessages?.cnt ?? 0),
      scrapedUsers: Number(scrapedUsers?.cnt ?? 0),
      totalMembers: Number(totalMembers?.cnt ?? 0),
    };
  }

  async oldestMessageId(accountId: string, groupId: string): Promise<string | undefined> {
    const row = await this.first(this.db
      .select({ messageId: messages.messageId })
      .from(messages)
      .where(and(eq(messages.accountId, accountId), eq(messages.groupId, groupId), eq(messages.isDeleted, 0)))
      .orderBy(asc(messages.messageTime), sql`${this.messageIdOrderExpr(messages.messageId)} ASC`)
      .limit(1));
    return row?.messageId;
  }

  async listMessages(query: MessageQuery): Promise<Array<Record<string, unknown>>> {
    const conditions: (SQL<unknown> | undefined)[] = [eq(messages.isDeleted, 0)];
    if (query.accountId) conditions.push(eq(messages.accountId, query.accountId));
    if (query.groupId) conditions.push(eq(messages.groupId, query.groupId));
    if (query.search?.trim()) {
      const parsed = this.parseSearchQuery(query.search);
      for (const senderTerm of parsed.senderTerms) {
        const senderSubq = this.db.select({ uid: users.uid }).from(users).where(like(users.screenName, `%${senderTerm}%`));
        conditions.push(or(like(messages.senderName, `%${senderTerm}%`), inArray(messages.senderUid, senderSubq)));
      }
      for (const textTerm of parsed.textTerms) {
        conditions.push(or(
          like(messages.content, `%${textTerm}%`),
          like(messages.senderName, `%${textTerm}%`),
          like(messages.senderUid, `%${textTerm}%`),
          like(messages.rawJson, `%${textTerm}%`),
        ));
      }
    }

    const selected = this.db
      .select()
      .from(messages)
      .where(and(...conditions))
      .orderBy(desc(messages.messageTime), sql`${this.messageIdOrderExpr(messages.messageId)} DESC`)
      .limit(query.limit)
      .as('selected');

    const rows = await this.db
      .select({
        accountId: selected.accountId,
        groupId: selected.groupId,
        groupName: groups.name,
        messageId: selected.messageId,
        messageTime: selected.messageTime,
        senderUid: selected.senderUid,
        senderName: sql<string | null>`coalesce(${selected.senderName}, ${users.screenName})`,
        senderAvatarUrl: users.avatarUrl,
        senderProfileUrl: users.profileUrl,
        content: selected.content,
        messageType: selected.messageType,
        subType: selected.subType,
        mediaType: selected.mediaType,
        recallStatus: selected.recallStatus,
        isSystem: selected.isSystem,
        messageKind: selected.messageKind,
        rawJson: selected.rawJson,
      })
      .from(selected)
      .leftJoin(groups, and(eq(groups.accountId, selected.accountId), eq(groups.groupId, selected.groupId)))
      .leftJoin(users, and(eq(users.accountId, selected.accountId), eq(users.uid, selected.senderUid)))
      .orderBy(asc(selected.messageTime), sql`${this.messageIdOrderExpr(selected.messageId)} ASC`)
      .execute() as Array<Record<string, unknown>>;

    return this.hydrateMessageRows(rows);
  }

  async messageContext(query: MessageContextQuery): Promise<Array<Record<string, unknown>>> {
    const before = Math.max(0, query.before ?? 30);
    const after = Math.max(0, query.after ?? 30);
    const target = await this.first(this.db
      .select({
        accountId: messages.accountId,
        groupId: messages.groupId,
        messageId: messages.messageId,
        messageTime: messages.messageTime,
      })
      .from(messages)
      .where(and(eq(messages.accountId, query.accountId), eq(messages.groupId, query.groupId), eq(messages.messageId, query.messageId)))
      .limit(1));
    if (!target) return [];

    const t = target.messageTime ?? 0;
    const mid = query.messageId;
    const base = and(eq(messages.accountId, query.accountId), eq(messages.groupId, query.groupId), eq(messages.isDeleted, 0))!;

    const older = (await this.queryMessages(
      and(base, or(
        lt(messages.messageTime, t),
        and(eq(messages.messageTime, t), lte(this.messageIdOrderExpr(messages.messageId), this.messageIdOrderExpr(mid))),
      ))!,
      true, before + 1,
    )).reverse();

    const newer = await this.queryMessages(
      and(base, or(
        gt(messages.messageTime, t),
        and(eq(messages.messageTime, t), gt(this.messageIdOrderExpr(messages.messageId), this.messageIdOrderExpr(mid))),
      ))!,
      false, after,
    );

    const deduped = new Map<string, Record<string, unknown>>();
    for (const row of [...older, ...newer]) deduped.set(this.messageKey(row), row);
    return this.hydrateMessageRows([...deduped.values()].sort((a, b) => {
      const timeA = Number(a.messageTime || 0);
      const timeB = Number(b.messageTime || 0);
      if (timeA !== timeB) return timeA - timeB;
      return compareMessageId(String(a.messageId), String(b.messageId));
    }));
  }

  async messageWindow(query: MessageWindowQuery): Promise<Array<Record<string, unknown>>> {
    const limit = Math.max(1, query.limit);
    const base = and(eq(messages.accountId, query.accountId), eq(messages.groupId, query.groupId), eq(messages.isDeleted, 0))!;

    if (query.beforeMessageId) {
      const cursor = await this.first(this.db
        .select({ messageTime: messages.messageTime })
        .from(messages)
        .where(and(eq(messages.accountId, query.accountId), eq(messages.groupId, query.groupId), eq(messages.messageId, query.beforeMessageId)))
        .limit(1));
      if (!cursor) return [];
      const t = cursor.messageTime ?? 0;
      return this.hydrateMessageRows((await this.queryMessages(
        and(base, or(
          lt(messages.messageTime, t),
          and(eq(messages.messageTime, t), lt(this.messageIdOrderExpr(messages.messageId), this.messageIdOrderExpr(query.beforeMessageId))),
        ))!,
        true, limit,
      )).reverse());
    }

    if (query.afterMessageId) {
      const cursor = await this.first(this.db
        .select({ messageTime: messages.messageTime })
        .from(messages)
        .where(and(eq(messages.accountId, query.accountId), eq(messages.groupId, query.groupId), eq(messages.messageId, query.afterMessageId)))
        .limit(1));
      if (!cursor) return [];
      const t = cursor.messageTime ?? 0;
      return this.hydrateMessageRows(await this.queryMessages(
        and(base, or(
          gt(messages.messageTime, t),
          and(eq(messages.messageTime, t), gt(this.messageIdOrderExpr(messages.messageId), this.messageIdOrderExpr(query.afterMessageId))),
        ))!,
        false, limit,
      ));
    }

    return this.hydrateMessageRows((await this.queryMessages(base, true, limit)).reverse());
  }

  async deleteMessages(accountId: string, groupId?: string): Promise<number> {
    const messageWhere = groupId
      ? and(eq(messages.accountId, accountId), eq(messages.groupId, groupId), eq(messages.isDeleted, 0))
      : and(eq(messages.accountId, accountId), eq(messages.isDeleted, 0));
    const result = await this.db
      .update(messages)
      .set({ isDeleted: 1, updatedAt: nowEpochSql })
      .where(messageWhere)
      .execute();
    return Number(result.rowCount ?? 0);
  }

  async pruneNonGroupConversations(accountId: string): Promise<number> {
    const untracked = await this.db
      .select({ accountId: groups.accountId, groupId: groups.groupId, rawJson: groups.rawJson })
      .from(groups)
      .where(and(
        eq(groups.accountId, accountId),
        eq(groups.tracked, 0),
        notExists(
          this.db
            .select({ one: sql<number>`1` })
            .from(messages)
            .where(and(eq(messages.accountId, groups.accountId), eq(messages.groupId, groups.groupId), eq(messages.isDeleted, 0))),
        ),
      ))
      .execute();

    let deleted = 0;
    for (const row of untracked) {
      const raw = row.rawJson ? this.safeParseJson(row.rawJson) : undefined;
      const type = typeof raw === 'object' && raw !== null && 'type' in raw ? Number((raw as { type?: unknown }).type) : undefined;
      if (type === 2) continue;
      const result = await this.db
        .delete(groups)
        .where(and(eq(groups.accountId, row.accountId), eq(groups.groupId, row.groupId)))
        .execute();
      deleted += Number(result.rowCount || 0);
    }
    return deleted;
  }
}
