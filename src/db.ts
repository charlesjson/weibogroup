import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { and, asc, desc, eq, gt, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { classifyMessage, type MessageKind } from './message-classifier.js';
import * as schema from './schema.js';

const {
  accounts,
  groups,
  users,
  messages,
  messageAssets,
  crawlState,
  historyJobs,
  userProfiles,
  groupMembers,
  proxyCache,
} = schema;

export interface StoredAccount {
  accountId: string;
  configId?: string;
  label?: string;
  profileDir: string;
  uid?: string;
  screenName?: string;
  avatarUrl?: string;
  enabled?: boolean;
  rawJson?: unknown;
  cookiesJson?: unknown;
}

export interface StoredUser {
  accountId: string;
  uid: string;
  screenName?: string;
  profileUrl?: string;
  avatarUrl?: string;
  rawJson: unknown;
}

export interface StoredMessage {
  accountId: string;
  groupId: string;
  messageId: string;
  messageTime?: number;
  senderUid?: string;
  senderName?: string;
  content?: string;
  messageType?: number;
  subType?: number;
  mediaType?: number;
  recallStatus?: number;
  isSystem?: boolean;
  messageKind?: MessageKind;
  rawJson: unknown;
}

export interface StoredUserProfile {
  uid: string;
  screenName?: string;
  gender?: string;
  birthday?: string;
  location?: string;
  education?: string;       // JSON: [{name, start_year, end_year, ...}]
  workExperience?: string;  // JSON: [{name, start_year, end_year, department, ...}]
  sunshineCredit?: number;
  registeredAt?: string;
  statusesCount?: number;
  friendsCount?: number;
  followersCount?: number;
  description?: string;
  profileUrl?: string;
  avatarUrl?: string;
  avatarHdUrl?: string;
  weiboLevel?: number;
  memberLevel?: number;
  verified?: number;
  verifiedType?: number;
  verifiedReason?: string;
  rawJson?: unknown;
}

export interface CachedAsset {
  contentType: string;
  data: Buffer;
  expiresAt: number;
}

export interface StoredAsset {
  accountId: string;
  groupId: string;
  messageId: string;
  assetType: string;
  assetKey: string;
  url?: string;
  title?: string;
  rawJson?: unknown;
}

export interface MessageQuery {
  accountId?: string;
  groupId?: string;
  search?: string;
  limit: number;
}

export interface MessageContextQuery {
  accountId: string;
  groupId: string;
  messageId: string;
  before?: number;
  after?: number;
}

export interface MessageWindowQuery {
  accountId: string;
  groupId: string;
  limit: number;
  beforeMessageId?: string;
  afterMessageId?: string;
}

export interface GroupRealtimeState {
  accountId: string;
  groupId: string;
  newestMessageId?: string;
  lastMessageTime?: number;
  messageCount: number;
}

export type HistoryJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface HistoryJobRecord {
  id: number;
  accountId: string;
  groupId: string;
  status: HistoryJobStatus;
  requestCount: number;
  requestedPages: number;
  fetchedCount: number;
  savedCount: number;
  exhausted: boolean;
  cursorMid?: string;
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  updatedAt: number;
}

interface ParsedSearchQuery {
  senderTerms: string[];
  textTerms: string[];
}

function mapHistoryJobRow(row: Record<string, unknown> | undefined): HistoryJobRecord | undefined {
  if (!row) return undefined;
  return {
    id: Number(row.id),
    accountId: String(row.accountId),
    groupId: String(row.groupId),
    status: String(row.status) as HistoryJobStatus,
    requestCount: Number(row.requestCount || 0),
    requestedPages: Number(row.requestedPages || 0),
    fetchedCount: Number(row.fetchedCount || 0),
    savedCount: Number(row.savedCount || 0),
    exhausted: Number(row.exhausted || 0) !== 0,
    cursorMid: row.cursorMid == null ? undefined : String(row.cursorMid),
    error: row.error == null ? undefined : String(row.error),
    createdAt: Number(row.createdAt || 0),
    startedAt: row.startedAt == null ? undefined : Number(row.startedAt),
    finishedAt: row.finishedAt == null ? undefined : Number(row.finishedAt),
    updatedAt: Number(row.updatedAt || 0),
  };
}

// Column set returned by the user-profile read endpoints (camelCase keys the API
// and frontend already consume). Reused by getUserProfile / listUserProfiles.
const USER_PROFILE_FIELDS = {
  uid: userProfiles.uid,
  screenName: userProfiles.screenName,
  gender: userProfiles.gender,
  birthday: userProfiles.birthday,
  location: userProfiles.location,
  education: userProfiles.education,
  workExperience: userProfiles.workExperience,
  sunshineCredit: userProfiles.sunshineCredit,
  registeredAt: userProfiles.registeredAt,
  statusesCount: userProfiles.statusesCount,
  friendsCount: userProfiles.friendsCount,
  followersCount: userProfiles.followersCount,
  description: userProfiles.description,
  profileUrl: userProfiles.profileUrl,
  avatarUrl: userProfiles.avatarUrl,
  avatarHdUrl: userProfiles.avatarHdUrl,
  weiboLevel: userProfiles.weiboLevel,
  memberLevel: userProfiles.memberLevel,
  verified: userProfiles.verified,
  verifiedType: userProfiles.verifiedType,
  verifiedReason: userProfiles.verifiedReason,
  scrapedAt: userProfiles.scrapedAt,
} as const;

export class ChatDatabase {
  private readonly sqlite: Database.Database;
  private readonly db: BetterSQLite3Database<typeof schema>;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.sqlite = new Database(path);
    this.sqlite.pragma('journal_mode = WAL');
    this.sqlite.pragma('foreign_keys = ON');
    this.db = drizzle(this.sqlite, { schema });
    this.bootstrap();
  }

  close(): void {
    this.sqlite.close();
  }

  // Apply Drizzle migrations. An already-populated database (created before
  // Drizzle was adopted) is baselined: the initial migration is stamped as
  // applied so the migrator does not try to recreate existing tables.
  private bootstrap(): void {
    const migrationsFolder = join(__dirname, '..', 'drizzle');
    const appTablesExist = Boolean(
      this.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'accounts'").get(),
    );
    const migrationsTableExists = Boolean(
      this.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'").get(),
    );

    if (appTablesExist && !migrationsTableExists) {
      const applied = readMigrationFiles({ migrationsFolder });
      this.sqlite.exec(
        'CREATE TABLE IF NOT EXISTS `__drizzle_migrations` (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)',
      );
      const insert = this.sqlite.prepare(
        'INSERT INTO `__drizzle_migrations` ("hash", "created_at") VALUES (?, ?)',
      );
      for (const migration of applied) insert.run(migration.hash, migration.folderMillis);
    }

    migrate(this.db, { migrationsFolder });
  }

  upsertAccount(account: StoredAccount): void {
    this.db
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
        updatedAt: sql`unixepoch()`,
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
          updatedAt: sql`unixepoch()`,
        },
      })
      .run();
  }

  updateAccountCookies(accountId: string, cookies: unknown): void {
    this.db
      .update(accounts)
      .set({ cookiesJson: JSON.stringify(cookies), updatedAt: sql`unixepoch()` })
      .where(eq(accounts.accountId, accountId))
      .run();
  }

  listAccounts(): Array<Record<string, unknown>> {
    return this.sqlite.prepare(`
      SELECT
        a.account_id AS accountId,
        a.config_id AS configId,
        a.label,
        a.profile_dir AS profileDir,
        a.uid,
        a.screen_name AS screenName,
        a.avatar_url AS avatarUrl,
        a.enabled,
        COUNT(DISTINCT g.group_id) AS groupCount,
        COUNT(DISTINCT m.group_id || ':' || m.message_id) AS messageCount
      FROM accounts a
      LEFT JOIN groups g ON g.account_id = a.account_id
      LEFT JOIN messages m ON m.account_id = a.account_id
      GROUP BY a.account_id
      ORDER BY a.updated_at DESC, a.account_id
    `).all() as Array<Record<string, unknown>>;
  }

  getAccount(accountId: string): Record<string, unknown> | undefined {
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
        cookiesJson: accounts.cookiesJson,
      })
      .from(accounts)
      .where(eq(accounts.accountId, accountId))
      .get();
  }

  getAccountByConfigId(configId: string): Record<string, unknown> | undefined {
    return this.db
      .select({ accountId: accounts.accountId, configId: accounts.configId })
      .from(accounts)
      .where(eq(accounts.configId, configId))
      .get();
  }

  renameAccount(oldId: string, newId: string): void {
    if (oldId === newId) return;
    this.sqlite.transaction(() => {
      for (const table of ['groups', 'messages', 'users', 'message_assets', 'crawl_state', 'history_jobs']) {
        this.sqlite.prepare(`UPDATE ${table} SET account_id = ? WHERE account_id = ?`).run(newId, oldId);
      }
      this.sqlite.prepare('UPDATE accounts SET account_id = ? WHERE account_id = ?').run(newId, oldId);
    })();
  }

  upsertGroup(accountId: string, groupId: string, name: string, rawJson?: unknown, tracked = true): void {
    this.db
      .insert(groups)
      .values({
        accountId,
        groupId,
        name,
        tracked: tracked ? 1 : 0,
        rawJson: rawJson == null ? null : JSON.stringify(rawJson),
        updatedAt: sql`unixepoch()`,
      })
      .onConflictDoUpdate({
        target: [groups.accountId, groups.groupId],
        set: {
          name: sql`excluded.name`,
          tracked: sql`CASE WHEN excluded.tracked = 1 THEN 1 ELSE groups.tracked END`,
          rawJson: sql`coalesce(excluded.raw_json, groups.raw_json)`,
          updatedAt: sql`unixepoch()`,
        },
      })
      .run();
  }

  setGroupTracked(accountId: string, groupId: string, tracked: boolean): void {
    this.db
      .update(groups)
      .set({ tracked: tracked ? 1 : 0, updatedAt: sql`unixepoch()` })
      .where(and(eq(groups.accountId, accountId), eq(groups.groupId, groupId)))
      .run();
  }

  listGroups(accountId?: string): Array<Record<string, unknown>> {
    const where = accountId ? 'WHERE g.account_id = ?' : '';
    const args = accountId ? [accountId] : [];
    return this.sqlite.prepare(`
      SELECT
        g.account_id AS accountId,
        g.group_id AS groupId,
        g.name,
        g.tracked,
        COUNT(m.message_id) AS messageCount,
        MIN(m.message_time) AS firstMessageTime,
        MAX(m.message_time) AS lastMessageTime,
        s.newest_mid AS newestMid,
        s.oldest_mid AS oldestMid,
        s.last_poll_at AS lastPollAt
      FROM groups g
      LEFT JOIN messages m ON m.account_id = g.account_id AND m.group_id = g.group_id AND m.is_deleted = 0
      LEFT JOIN crawl_state s ON s.account_id = g.account_id AND s.group_id = g.group_id
      ${where}
      GROUP BY g.account_id, g.group_id
      ORDER BY g.name
    `).all(...args) as Array<Record<string, unknown>>;
  }

  listGroupRealtimeStates(accountId?: string): GroupRealtimeState[] {
    const where = accountId ? 'WHERE g.account_id = ?' : '';
    const args = accountId ? [accountId] : [];
    return (this.sqlite.prepare(`
      SELECT
        g.account_id AS accountId,
        g.group_id AS groupId,
        COUNT(m.message_id) AS messageCount,
        MAX(m.message_time) AS lastMessageTime,
        (
          SELECT m2.message_id
          FROM messages m2
          WHERE m2.account_id = g.account_id AND m2.group_id = g.group_id AND m2.is_deleted = 0
          ORDER BY m2.message_time DESC, CAST(m2.message_id AS INTEGER) DESC
          LIMIT 1
        ) AS newestMessageId
      FROM groups g
      LEFT JOIN messages m ON m.account_id = g.account_id AND m.group_id = g.group_id AND m.is_deleted = 0
      ${where}
      GROUP BY g.account_id, g.group_id
      ORDER BY g.account_id, g.group_id
    `).all(...args) as Array<Record<string, unknown>>).map((row) => ({
      accountId: String(row.accountId),
      groupId: String(row.groupId),
      newestMessageId: row.newestMessageId == null ? undefined : String(row.newestMessageId),
      lastMessageTime: row.lastMessageTime == null ? undefined : Number(row.lastMessageTime),
      messageCount: Number(row.messageCount || 0),
    }));
  }

  trackedGroups(accountId: string): Array<{ accountId: string; groupId: string; name: string }> {
    return this.db
      .select({ accountId: groups.accountId, groupId: groups.groupId, name: groups.name })
      .from(groups)
      .where(and(eq(groups.accountId, accountId), eq(groups.tracked, 1)))
      .orderBy(asc(groups.name))
      .all();
  }

  upsertUser(user: StoredUser): void {
    this.db
      .insert(users)
      .values({
        accountId: user.accountId,
        uid: user.uid,
        screenName: user.screenName ?? null,
        profileUrl: user.profileUrl ?? null,
        avatarUrl: user.avatarUrl ?? null,
        rawJson: JSON.stringify(user.rawJson),
        updatedAt: sql`unixepoch()`,
      })
      .onConflictDoUpdate({
        target: [users.accountId, users.uid],
        set: {
          screenName: sql`coalesce(excluded.screen_name, users.screen_name)`,
          profileUrl: sql`coalesce(excluded.profile_url, users.profile_url)`,
          avatarUrl: sql`coalesce(excluded.avatar_url, users.avatar_url)`,
          rawJson: sql`excluded.raw_json`,
          updatedAt: sql`unixepoch()`,
        },
      })
      .run();
  }

  upsertMessage(message: StoredMessage): boolean {
    const classification = classifyMessage(message);
    const isSystem = message.isSystem ?? classification.isSystem;
    const messageKind = message.messageKind ?? classification.messageKind;
    const result = this.db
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
        insertedAt: sql`unixepoch()`,
        updatedAt: sql`unixepoch()`,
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
          updatedAt: sql`unixepoch()`,
        },
      })
      .run();

    return result.changes > 0;
  }

  listBrokenFidAssets(): Array<{ accountId: string; groupId: string; messageId: string; assetKey: string }> {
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
      .all();
  }

  getCachedAsset(cacheKey: string): CachedAsset | undefined {
    const now = Math.floor(Date.now() / 1000);
    const row = this.db
      .select({ contentType: proxyCache.contentType, data: proxyCache.data, expiresAt: proxyCache.expiresAt })
      .from(proxyCache)
      .where(and(eq(proxyCache.cacheKey, cacheKey), gt(proxyCache.expiresAt, now)))
      .get();
    if (!row) return undefined;
    return { contentType: row.contentType, data: row.data as Buffer, expiresAt: row.expiresAt * 1000 };
  }

  setCachedAsset(cacheKey: string, entry: CachedAsset): void {
    this.db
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
      .run();
  }

  evictExpiredCachedAssets(): number {
    const now = Math.floor(Date.now() / 1000);
    const result = this.db.delete(proxyCache).where(lte(proxyCache.expiresAt, now)).run();
    return Number(result.changes || 0);
  }

  upsertUserProfile(profile: StoredUserProfile): void {
    const now = Math.floor(Date.now() / 1000);
    this.db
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
        // Bind NULL (not the column default) so the ON CONFLICT coalesce keeps
        // the existing value; cast satisfies the NOT NULL column's insert type.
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
      .run();
  }

  getUserProfile(uid: string): Record<string, unknown> | undefined {
    return this.db
      .select({ ...USER_PROFILE_FIELDS, updatedAt: userProfiles.updatedAt })
      .from(userProfiles)
      .where(eq(userProfiles.uid, uid))
      .get();
  }

  countUserProfiles(options: { groupId?: string; accountId?: string } = {}): number {
    const { groupId, accountId } = options;
    if (groupId && accountId) {
      const row = this.db
        .select({ cnt: sql<number>`count(*)` })
        .from(groupMembers)
        .innerJoin(userProfiles, eq(userProfiles.uid, groupMembers.uid))
        .where(and(eq(groupMembers.accountId, accountId), eq(groupMembers.groupId, groupId)))
        .get();
      return Number(row?.cnt ?? 0);
    }
    const row = this.db.select({ cnt: sql<number>`count(*)` }).from(userProfiles).get();
    return Number(row?.cnt ?? 0);
  }

  listUserProfiles(options: { groupId?: string; accountId?: string; limit?: number; offset?: number } = {}): Array<Record<string, unknown>> {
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
        .all();
    }
    return this.db
      .select(USER_PROFILE_FIELDS)
      .from(userProfiles)
      .orderBy(desc(userProfiles.updatedAt))
      .limit(limit)
      .offset(offset)
      .all();
  }

  upsertGroupMember(accountId: string, groupId: string, uid: string): void {
    const now = Math.floor(Date.now() / 1000);
    this.db
      .insert(groupMembers)
      .values({ accountId, groupId, uid, firstSeenAt: now, lastSeenAt: now })
      .onConflictDoUpdate({
        target: [groupMembers.accountId, groupMembers.groupId, groupMembers.uid],
        set: { lastSeenAt: sql`excluded.last_seen_at` },
      })
      .run();
  }

  getGroupMemberCount(accountId: string, groupId: string): number {
    const row = this.db
      .select({ cnt: sql<number>`count(*)` })
      .from(groupMembers)
      .where(and(eq(groupMembers.accountId, accountId), eq(groupMembers.groupId, groupId)))
      .get();
    return Number(row?.cnt ?? 0);
  }

  listGroupMemberUids(accountId: string, groupId: string): string[] {
    return this.db
      .select({ uid: groupMembers.uid })
      .from(groupMembers)
      .where(and(eq(groupMembers.accountId, accountId), eq(groupMembers.groupId, groupId)))
      .orderBy(desc(groupMembers.lastSeenAt))
      .all()
      .map((r) => r.uid);
  }

  listUidsNeedingProfileScrape(accountId: string, groupId: string, staleBefore: number): string[] {
    const staleTs = Math.floor(staleBefore / 1000);
    return this.db
      .select({ uid: groupMembers.uid })
      .from(groupMembers)
      .leftJoin(userProfiles, eq(userProfiles.uid, groupMembers.uid))
      .where(
        and(
          eq(groupMembers.accountId, accountId),
          eq(groupMembers.groupId, groupId),
          // Scrape if: never seen, only seeded (no raw_json from a full scrape yet), or stale.
          or(isNull(userProfiles.uid), isNull(userProfiles.rawJson), lt(userProfiles.scrapedAt, staleTs)),
        ),
      )
      .orderBy(desc(groupMembers.lastSeenAt))
      .all()
      .map((r) => r.uid);
  }

  upsertAsset(asset: StoredAsset): void {
    this.db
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
        updatedAt: sql`unixepoch()`,
      })
      .onConflictDoUpdate({
        target: [messageAssets.accountId, messageAssets.groupId, messageAssets.messageId, messageAssets.assetType, messageAssets.assetKey],
        set: {
          url: sql`coalesce(excluded.url, message_assets.url)`,
          title: sql`coalesce(excluded.title, message_assets.title)`,
          rawJson: sql`coalesce(excluded.raw_json, message_assets.raw_json)`,
          updatedAt: sql`unixepoch()`,
        },
      })
      .run();
  }

  updateState(accountId: string, groupId: string, patch: { newestMid?: string; oldestMid?: string; lastHistoryAt?: number; lastPollAt?: number }): void {
    this.db
      .insert(crawlState)
      .values({
        accountId,
        groupId,
        newestMid: patch.newestMid ?? null,
        oldestMid: patch.oldestMid ?? null,
        lastHistoryAt: patch.lastHistoryAt ?? null,
        lastPollAt: patch.lastPollAt ?? null,
        updatedAt: sql`unixepoch()`,
      })
      .onConflictDoUpdate({
        target: [crawlState.accountId, crawlState.groupId],
        set: {
          newestMid: sql`coalesce(excluded.newest_mid, crawl_state.newest_mid)`,
          oldestMid: sql`coalesce(excluded.oldest_mid, crawl_state.oldest_mid)`,
          lastHistoryAt: sql`coalesce(excluded.last_history_at, crawl_state.last_history_at)`,
          lastPollAt: sql`coalesce(excluded.last_poll_at, crawl_state.last_poll_at)`,
          updatedAt: sql`unixepoch()`,
        },
      })
      .run();
  }

  getState(accountId: string, groupId: string): { newestMid?: string; oldestMid?: string } {
    const row = this.db
      .select({ newestMid: crawlState.newestMid, oldestMid: crawlState.oldestMid })
      .from(crawlState)
      .where(and(eq(crawlState.accountId, accountId), eq(crawlState.groupId, groupId)))
      .get();
    return { newestMid: row?.newestMid ?? undefined, oldestMid: row?.oldestMid ?? undefined };
  }

  getActiveHistoryJob(accountId: string, groupId: string): HistoryJobRecord | undefined {
    const row = this.sqlite.prepare(`
      SELECT
        id,
        account_id AS accountId,
        group_id AS groupId,
        status,
        request_count AS requestCount,
        requested_pages AS requestedPages,
        fetched_count AS fetchedCount,
        saved_count AS savedCount,
        exhausted,
        cursor_mid AS cursorMid,
        error,
        created_at AS createdAt,
        started_at AS startedAt,
        finished_at AS finishedAt,
        updated_at AS updatedAt
      FROM history_jobs
      WHERE account_id = ? AND group_id = ? AND status IN ('queued', 'running')
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    `).get(accountId, groupId) as Record<string, unknown> | undefined;
    return mapHistoryJobRow(row);
  }

  enqueueHistoryJob(accountId: string, groupId: string, requestCount: number, requestedPages = 1): HistoryJobRecord {
    const now = Math.floor(Date.now() / 1000);
    const existing = this.getActiveHistoryJob(accountId, groupId);
    if (existing) return existing;

    const state = this.getState(accountId, groupId);
    const cursorMid = state.oldestMid || this.oldestMessageId(accountId, groupId) || '0';
    const result = this.db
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
      .run();

    return this.getHistoryJob(Number(result.lastInsertRowid)) as HistoryJobRecord;
  }

  claimNextHistoryJob(accountId: string): HistoryJobRecord | undefined {
    const now = Math.floor(Date.now() / 1000);
    this.sqlite.exec('BEGIN IMMEDIATE TRANSACTION');
    try {
      const row = this.sqlite.prepare(`
        SELECT
          id,
          account_id AS accountId,
          group_id AS groupId,
          status,
          request_count AS requestCount,
          requested_pages AS requestedPages,
          fetched_count AS fetchedCount,
          saved_count AS savedCount,
          exhausted,
          cursor_mid AS cursorMid,
          error,
          created_at AS createdAt,
          started_at AS startedAt,
          finished_at AS finishedAt,
          updated_at AS updatedAt
        FROM history_jobs
        WHERE account_id = ? AND status = 'queued'
        ORDER BY created_at ASC, id ASC
        LIMIT 1
      `).get(accountId) as Record<string, unknown> | undefined;
      if (!row) {
        this.sqlite.exec('COMMIT');
        return undefined;
      }

      this.sqlite.prepare(`
        UPDATE history_jobs
        SET status = 'running',
            started_at = coalesce(started_at, ?),
            finished_at = NULL,
            error = NULL,
            updated_at = ?
        WHERE id = ?
      `).run(now, now, Number(row.id));

      this.sqlite.exec('COMMIT');
      return this.getHistoryJob(Number(row.id));
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }

  completeHistoryJob(
    id: number,
    patch: { fetchedCount: number; savedCount: number; exhausted: boolean; cursorMid?: string; error?: string },
  ): HistoryJobRecord | undefined {
    const now = Math.floor(Date.now() / 1000);
    const status = patch.error ? 'failed' : 'succeeded';
    this.sqlite.prepare(`
      UPDATE history_jobs
      SET status = ?,
          fetched_count = ?,
          saved_count = ?,
          exhausted = ?,
          cursor_mid = ?,
          error = ?,
          finished_at = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      status,
      patch.fetchedCount,
      patch.savedCount,
      patch.exhausted ? 1 : 0,
      patch.cursorMid ?? null,
      patch.error ?? null,
      now,
      now,
      id,
    );
    return this.getHistoryJob(id);
  }

  failHistoryJob(id: number, error: string): HistoryJobRecord | undefined {
    const now = Math.floor(Date.now() / 1000);
    this.sqlite.prepare(`
      UPDATE history_jobs
      SET status = 'failed',
          error = ?,
          finished_at = ?,
          updated_at = ?
      WHERE id = ?
    `).run(error, now, now, id);
    return this.getHistoryJob(id);
  }

  getHistoryJob(id: number): HistoryJobRecord | undefined {
    const row = this.sqlite.prepare(`
      SELECT
        id,
        account_id AS accountId,
        group_id AS groupId,
        status,
        request_count AS requestCount,
        requested_pages AS requestedPages,
        fetched_count AS fetchedCount,
        saved_count AS savedCount,
        exhausted,
        cursor_mid AS cursorMid,
        error,
        created_at AS createdAt,
        started_at AS startedAt,
        finished_at AS finishedAt,
        updated_at AS updatedAt
      FROM history_jobs
      WHERE id = ?
      LIMIT 1
    `).get(id) as Record<string, unknown> | undefined;
    return mapHistoryJobRow(row);
  }

  listRecentHistoryJobs(sinceUpdatedAt?: number): HistoryJobRecord[] {
    const rows = this.sqlite.prepare(`
      SELECT
        id,
        account_id AS accountId,
        group_id AS groupId,
        status,
        request_count AS requestCount,
        requested_pages AS requestedPages,
        fetched_count AS fetchedCount,
        saved_count AS savedCount,
        exhausted,
        cursor_mid AS cursorMid,
        error,
        created_at AS createdAt,
        started_at AS startedAt,
        finished_at AS finishedAt,
        updated_at AS updatedAt
      FROM history_jobs
      WHERE updated_at > ?
      ORDER BY updated_at ASC, id ASC
    `).all(sinceUpdatedAt ?? 0) as Array<Record<string, unknown>>;
    return rows.map((row) => mapHistoryJobRow(row)).filter((row): row is HistoryJobRecord => Boolean(row));
  }

  getAdminStats(): { trackedGroups: number; totalMessages: number; scrapedUsers: number; totalMembers: number } {
    const cnt = sql<number>`count(*)`;
    const trackedGroups = this.db.select({ cnt }).from(groups).where(eq(groups.tracked, 1)).get();
    const totalMessages = this.db.select({ cnt }).from(messages).where(eq(messages.isDeleted, 0)).get();
    const scrapedUsers = this.db.select({ cnt }).from(userProfiles).get();
    const totalMembers = this.db.select({ cnt }).from(groupMembers).get();
    return {
      trackedGroups: Number(trackedGroups?.cnt ?? 0),
      totalMessages: Number(totalMessages?.cnt ?? 0),
      scrapedUsers: Number(scrapedUsers?.cnt ?? 0),
      totalMembers: Number(totalMembers?.cnt ?? 0),
    };
  }

  oldestMessageId(accountId: string, groupId: string): string | undefined {
    const row = this.db
      .select({ messageId: messages.messageId })
      .from(messages)
      .where(and(eq(messages.accountId, accountId), eq(messages.groupId, groupId), eq(messages.isDeleted, 0)))
      .orderBy(asc(messages.messageTime), sql`CAST(message_id AS INTEGER) ASC`)
      .limit(1)
      .get();
    return row?.messageId;
  }

  listMessages(query: MessageQuery): Array<Record<string, unknown>> {
    const filters: string[] = ['is_deleted = 0'];
    const args: Array<string | number> = [];

    if (query.accountId) {
      filters.push('account_id = ?');
      args.push(query.accountId);
    }
    if (query.groupId) {
      filters.push('group_id = ?');
      args.push(query.groupId);
    }
    if (query.search?.trim()) {
      const parsed = this.parseSearchQuery(query.search);
      for (const senderTerm of parsed.senderTerms) {
        filters.push('(sender_name LIKE ? OR sender_uid IN (SELECT uid FROM users WHERE screen_name LIKE ?))');
        const like = `%${senderTerm}%`;
        args.push(like, like);
      }
      for (const textTerm of parsed.textTerms) {
        filters.push('(content LIKE ? OR sender_name LIKE ? OR sender_uid LIKE ? OR raw_json LIKE ?)');
        const like = `%${textTerm}%`;
        args.push(like, like, like, like);
      }
    }

    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    const rows = this.sqlite.prepare(`
      WITH selected AS (
        SELECT *
        FROM messages
        ${where}
        ORDER BY message_time DESC, CAST(message_id AS INTEGER) DESC
        LIMIT ?
      )
      SELECT
        m.account_id AS accountId,
        m.group_id AS groupId,
        g.name AS groupName,
        m.message_id AS messageId,
        m.message_time AS messageTime,
        m.sender_uid AS senderUid,
        COALESCE(m.sender_name, u.screen_name) AS senderName,
        u.avatar_url AS senderAvatarUrl,
        u.profile_url AS senderProfileUrl,
        m.content,
        m.message_type AS messageType,
        m.sub_type AS subType,
        m.media_type AS mediaType,
        m.recall_status AS recallStatus,
        m.is_system AS isSystem,
        m.message_kind AS messageKind,
        m.raw_json AS rawJson
      FROM selected m
      LEFT JOIN groups g ON g.account_id = m.account_id AND g.group_id = m.group_id
      LEFT JOIN users u ON u.account_id = m.account_id AND u.uid = m.sender_uid
      ORDER BY m.message_time ASC, CAST(m.message_id AS INTEGER) ASC
    `).all(...args, query.limit) as Array<Record<string, unknown>>;

    return this.hydrateMessageRows(rows);
  }

  messageContext(query: MessageContextQuery): Array<Record<string, unknown>> {
    const before = Math.max(0, query.before ?? 30);
    const after = Math.max(0, query.after ?? 30);
    const target = this.sqlite.prepare(`
      SELECT account_id AS accountId, group_id AS groupId, message_id AS messageId, message_time AS messageTime
      FROM messages
      WHERE account_id = ? AND group_id = ? AND message_id = ?
    `).get(query.accountId, query.groupId, query.messageId) as
      | { accountId: string; groupId: string; messageId: string; messageTime: number | null }
      | undefined;

    if (!target) return [];

    const older = this.selectMessageRows(`
      SELECT *
      FROM messages
      WHERE account_id = ? AND group_id = ? AND is_deleted = 0
        AND (message_time < ? OR (message_time = ? AND CAST(message_id AS INTEGER) <= CAST(? AS INTEGER)))
      ORDER BY message_time DESC, CAST(message_id AS INTEGER) DESC
      LIMIT ?
    `, [query.accountId, query.groupId, target.messageTime ?? 0, target.messageTime ?? 0, query.messageId, before + 1]).reverse();

    const newer = this.selectMessageRows(`
      SELECT *
      FROM messages
      WHERE account_id = ? AND group_id = ? AND is_deleted = 0
        AND (message_time > ? OR (message_time = ? AND CAST(message_id AS INTEGER) > CAST(? AS INTEGER)))
      ORDER BY message_time ASC, CAST(message_id AS INTEGER) ASC
      LIMIT ?
    `, [query.accountId, query.groupId, target.messageTime ?? 0, target.messageTime ?? 0, query.messageId, after]);

    const deduped = new Map<string, Record<string, unknown>>();
    for (const row of [...older, ...newer]) deduped.set(this.messageKey(row), row);
    return this.hydrateMessageRows([...deduped.values()].sort((a, b) => {
      const timeA = Number(a.messageTime || 0);
      const timeB = Number(b.messageTime || 0);
      if (timeA !== timeB) return timeA - timeB;
      const idA = BigInt(String(a.messageId));
      const idB = BigInt(String(b.messageId));
      return idA < idB ? -1 : idA > idB ? 1 : 0;
    }));
  }

  messageWindow(query: MessageWindowQuery): Array<Record<string, unknown>> {
    const limit = Math.max(1, query.limit);

    if (query.beforeMessageId) {
      const cursor = this.sqlite.prepare(`
        SELECT message_time AS messageTime
        FROM messages
        WHERE account_id = ? AND group_id = ? AND message_id = ?
      `).get(query.accountId, query.groupId, query.beforeMessageId) as { messageTime: number | null } | undefined;
      if (!cursor) return [];
      const rows = this.selectMessageRows(`
        SELECT *
        FROM messages
        WHERE account_id = ? AND group_id = ? AND is_deleted = 0
          AND (message_time < ? OR (message_time = ? AND CAST(message_id AS INTEGER) < CAST(? AS INTEGER)))
        ORDER BY message_time DESC, CAST(message_id AS INTEGER) DESC
        LIMIT ?
      `, [query.accountId, query.groupId, cursor.messageTime ?? 0, cursor.messageTime ?? 0, query.beforeMessageId, limit]).reverse();
      return this.hydrateMessageRows(rows);
    }

    if (query.afterMessageId) {
      const cursor = this.sqlite.prepare(`
        SELECT message_time AS messageTime
        FROM messages
        WHERE account_id = ? AND group_id = ? AND message_id = ?
      `).get(query.accountId, query.groupId, query.afterMessageId) as { messageTime: number | null } | undefined;
      if (!cursor) return [];
      const rows = this.selectMessageRows(`
        SELECT *
        FROM messages
        WHERE account_id = ? AND group_id = ? AND is_deleted = 0
          AND (message_time > ? OR (message_time = ? AND CAST(message_id AS INTEGER) > CAST(? AS INTEGER)))
        ORDER BY message_time ASC, CAST(message_id AS INTEGER) ASC
        LIMIT ?
      `, [query.accountId, query.groupId, cursor.messageTime ?? 0, cursor.messageTime ?? 0, query.afterMessageId, limit]);
      return this.hydrateMessageRows(rows);
    }

    const rows = this.selectMessageRows(`
      SELECT *
      FROM messages
      WHERE account_id = ? AND group_id = ? AND is_deleted = 0
      ORDER BY message_time DESC, CAST(message_id AS INTEGER) DESC
      LIMIT ?
    `, [query.accountId, query.groupId, limit]).reverse();
    return this.hydrateMessageRows(rows);
  }

  deleteMessages(accountId: string, groupId?: string): number {
    const messageWhere = groupId
      ? and(eq(messages.accountId, accountId), eq(messages.groupId, groupId), eq(messages.isDeleted, 0))
      : and(eq(messages.accountId, accountId), eq(messages.isDeleted, 0));
    const result = this.db
      .update(messages)
      .set({ isDeleted: 1, updatedAt: sql`unixepoch()` })
      .where(messageWhere)
      .run();
    return Number(result.changes);
  }

  pruneNonGroupConversations(accountId: string): number {
    const rows = this.sqlite.prepare(`
      SELECT g.account_id AS accountId, g.group_id AS groupId, g.raw_json AS rawJson
      FROM groups g
      WHERE g.account_id = ? AND g.tracked = 0
        AND NOT EXISTS (
          SELECT 1 FROM messages m
          WHERE m.account_id = g.account_id AND m.group_id = g.group_id AND m.is_deleted = 0
        )
    `).all(accountId) as Array<{ accountId: string; groupId: string; rawJson: string | null }>;

    let deleted = 0;
    for (const row of rows) {
      const raw = row.rawJson ? this.safeParseJson(row.rawJson) : undefined;
      const type = typeof raw === 'object' && raw !== null && 'type' in raw ? Number((raw as { type?: unknown }).type) : undefined;
      if (type === 2) continue;
      const result = this.sqlite.prepare('DELETE FROM groups WHERE account_id = ? AND group_id = ?').run(row.accountId, row.groupId);
      deleted += Number(result.changes || 0);
    }
    return deleted;
  }

  private assetsForRows(rows: Array<Record<string, unknown>>): Map<string, Array<Record<string, unknown>>> {
    const grouped = new Map<string, Array<Record<string, unknown>>>();
    const chunkSize = 150;

    for (let start = 0; start < rows.length; start += chunkSize) {
      const chunk = rows.slice(start, start + chunkSize);
      const clauses = chunk.map(() => '(account_id = ? AND group_id = ? AND message_id = ?)').join(' OR ');
      const args = chunk.flatMap((row) => [String(row.accountId), String(row.groupId), String(row.messageId)]);
      const assets = this.sqlite.prepare(`
        SELECT account_id AS accountId, group_id AS groupId, message_id AS messageId,
          asset_type AS assetType, asset_key AS assetKey, url, title
        FROM message_assets
        WHERE ${clauses}
        ORDER BY asset_type, id
      `).all(...args) as Array<Record<string, unknown>>;

      for (const asset of assets) {
        const key = this.messageKey(asset);
        const bucket = grouped.get(key) || [];
        bucket.push(asset);
        grouped.set(key, bucket);
      }
    }
    return grouped;
  }

  private messageKey(row: Record<string, unknown>): string {
    return `${row.accountId}:${row.groupId}:${row.messageId}`;
  }

  private selectMessageRows(innerSql: string, args: Array<string | number>): Array<Record<string, unknown>> {
    return this.sqlite.prepare(`
      SELECT
        m.account_id AS accountId,
        m.group_id AS groupId,
        g.name AS groupName,
        m.message_id AS messageId,
        m.message_time AS messageTime,
        m.sender_uid AS senderUid,
        COALESCE(m.sender_name, u.screen_name) AS senderName,
        u.avatar_url AS senderAvatarUrl,
        u.profile_url AS senderProfileUrl,
        m.content,
        m.message_type AS messageType,
        m.sub_type AS subType,
        m.media_type AS mediaType,
        m.recall_status AS recallStatus,
        m.is_system AS isSystem,
        m.message_kind AS messageKind,
        m.raw_json AS rawJson
      FROM (${innerSql}) m
      LEFT JOIN groups g ON g.account_id = m.account_id AND g.group_id = m.group_id
      LEFT JOIN users u ON u.account_id = m.account_id AND u.uid = m.sender_uid
    `).all(...args) as Array<Record<string, unknown>>;
  }

  private hydrateMessageRows(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
    if (!rows.length) return [];
    const assetsByMessage = this.assetsForRows(rows);
    return rows.map((row) => ({
      ...row,
      rawJson: this.safeParseJson(String(row.rawJson || '{}')),
      assets: assetsByMessage.get(this.messageKey(row)) || [],
    }));
  }

  private safeParseJson(raw: string): unknown {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  private parseSearchQuery(raw: string): ParsedSearchQuery {
    const tokens = raw.match(/"[^"]+"|\S+/g) || [];
    const parsed: ParsedSearchQuery = { senderTerms: [], textTerms: [] };

    for (const token of tokens) {
      const normalized = token.replace(/^"|"$/g, '').trim();
      if (!normalized) continue;
      if (normalized.toLowerCase().startsWith('from:')) {
        const value = normalized.slice(5).trim();
        if (value) parsed.senderTerms.push(value);
        continue;
      }
      parsed.textTerms.push(normalized);
    }

    if (!parsed.senderTerms.length && !parsed.textTerms.length && raw.trim()) {
      parsed.textTerms.push(raw.trim());
    }

    return parsed;
  }
}
