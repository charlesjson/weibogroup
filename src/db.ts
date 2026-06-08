import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { and, asc, desc, eq, gt, gte, inArray, isNull, like, lt, lte, notExists, or, sql, type SQL } from 'drizzle-orm';
import { classifyMessage, type MessageKind } from './message-classifier.js';
import * as schema from './schema.js';

const {
  accounts,
  groups,
  users,
  messages,
  messageAssets,
  historyJobs,
  crawlSessions,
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
  jobKind: string;
  requestCount: number;
  requestedPages: number;
  fetchedCount: number;
  savedCount: number;
  exhausted: boolean;
  cursorMid?: string;
  targetMid?: string;
  sessionId?: number;
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  updatedAt: number;
}

export interface CrawlSessionRecord {
  id: number;
  accountId: string;
  groupId: string;
  sessionNewest: string;
  sessionOldest: string;
  gapFilledAt?: number;
  lastPollAt?: number;
  lastHistoryAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface GapRecord {
  sessionId: number;
  cursorMid: string;
  targetMid: string;
}

interface ParsedSearchQuery {
  senderTerms: string[];
  textTerms: string[];
}

function mapCrawlSessionRow(row: Record<string, unknown> | undefined): CrawlSessionRecord | undefined {
  if (!row) return undefined;
  return {
    id: Number(row.id),
    accountId: String(row.accountId),
    groupId: String(row.groupId),
    sessionNewest: String(row.sessionNewest),
    sessionOldest: String(row.sessionOldest),
    gapFilledAt: row.gapFilledAt == null ? undefined : Number(row.gapFilledAt),
    lastPollAt: row.lastPollAt == null ? undefined : Number(row.lastPollAt),
    lastHistoryAt: row.lastHistoryAt == null ? undefined : Number(row.lastHistoryAt),
    createdAt: Number(row.createdAt || 0),
    updatedAt: Number(row.updatedAt || 0),
  };
}

function mapHistoryJobRow(row: Record<string, unknown> | undefined): HistoryJobRecord | undefined {
  if (!row) return undefined;
  return {
    id: Number(row.id),
    accountId: String(row.accountId),
    groupId: String(row.groupId),
    status: String(row.status) as HistoryJobStatus,
    jobKind: row.jobKind == null ? 'manual' : String(row.jobKind),
    requestCount: Number(row.requestCount || 0),
    requestedPages: Number(row.requestedPages || 0),
    fetchedCount: Number(row.fetchedCount || 0),
    savedCount: Number(row.savedCount || 0),
    exhausted: Number(row.exhausted || 0) !== 0,
    cursorMid: row.cursorMid == null ? undefined : String(row.cursorMid),
    targetMid: row.targetMid == null ? undefined : String(row.targetMid),
    sessionId: row.sessionId == null ? undefined : Number(row.sessionId),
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
      .all() as Array<Record<string, unknown>>;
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
      this.db.update(groups).set({ accountId: newId }).where(eq(groups.accountId, oldId)).run();
      this.db.update(messages).set({ accountId: newId }).where(eq(messages.accountId, oldId)).run();
      this.db.update(users).set({ accountId: newId }).where(eq(users.accountId, oldId)).run();
      this.db.update(messageAssets).set({ accountId: newId }).where(eq(messageAssets.accountId, oldId)).run();
      this.db.update(crawlSessions).set({ accountId: newId }).where(eq(crawlSessions.accountId, oldId)).run();
      this.db.update(historyJobs).set({ accountId: newId }).where(eq(historyJobs.accountId, oldId)).run();
      this.db.update(accounts).set({ accountId: newId }).where(eq(accounts.accountId, oldId)).run();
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
      .groupBy(groups.accountId, groups.groupId)
      .orderBy(asc(groups.name))
      .all() as Array<Record<string, unknown>>;
  }

  listGroupRealtimeStates(accountId?: string): GroupRealtimeState[] {
    const rows = this.db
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
          ORDER BY ${messages.messageTime} DESC, CAST(${messages.messageId} AS INTEGER) DESC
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
      .all();
    return rows.map((row) => ({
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

  latestSession(accountId: string, groupId: string): CrawlSessionRecord | undefined {
    const row = this.db
      .select()
      .from(crawlSessions)
      .where(and(eq(crawlSessions.accountId, accountId), eq(crawlSessions.groupId, groupId)))
      .orderBy(desc(crawlSessions.createdAt), desc(crawlSessions.id))
      .limit(1)
      .get();
    return mapCrawlSessionRow(row as unknown as Record<string, unknown> | undefined);
  }

  newestMessageId(accountId: string, groupId: string): string | undefined {
    const row = this.db
      .select({ messageId: messages.messageId })
      .from(messages)
      .where(and(eq(messages.accountId, accountId), eq(messages.groupId, groupId), eq(messages.isDeleted, 0)))
      .orderBy(desc(messages.messageTime), sql`CAST(message_id AS INTEGER) DESC`)
      .limit(1)
      .get();
    return row?.messageId;
  }

  // newestMid is intentionally ignored — session_newest is immutable; the actual
  // running newest is always read live from the messages table via newestMessageId().
  // oldestMid only moves backward (MIN semantics).
  updateState(accountId: string, groupId: string, patch: { newestMid?: string; oldestMid?: string; lastHistoryAt?: number; lastPollAt?: number }): void {
    const session = this.latestSession(accountId, groupId);
    if (!session) return;
    const now = Math.floor(Date.now() / 1000);

    const sessionOldest =
      patch.oldestMid != null && BigInt(patch.oldestMid) < BigInt(session.sessionOldest)
        ? patch.oldestMid
        : undefined;

    if (sessionOldest == null && patch.lastHistoryAt == null && patch.lastPollAt == null) return;

    this.db
      .update(crawlSessions)
      .set({
        ...(sessionOldest != null ? { sessionOldest } : {}),
        ...(patch.lastHistoryAt != null ? { lastHistoryAt: patch.lastHistoryAt } : {}),
        ...(patch.lastPollAt != null ? { lastPollAt: patch.lastPollAt } : {}),
        updatedAt: now,
      })
      .where(eq(crawlSessions.id, session.id))
      .run();
  }

  getState(accountId: string, groupId: string): { newestMid?: string; oldestMid?: string; lastPollAt?: number; lastHistoryAt?: number } {
    const session = this.latestSession(accountId, groupId);
    if (!session) return {};
    return {
      newestMid: session.sessionNewest,
      oldestMid: session.sessionOldest,
      lastPollAt: session.lastPollAt,
      lastHistoryAt: session.lastHistoryAt,
    };
  }

  sealGap(sessionId: number): void {
    const now = Math.floor(Date.now() / 1000);
    this.db
      .update(crawlSessions)
      .set({ gapFilledAt: now, updatedAt: now })
      .where(eq(crawlSessions.id, sessionId))
      .run();
  }

  pruneOldSessions(accountId: string, groupId: string, keepCount = 10): void {
    const sessions = this.listSessions(accountId, groupId);
    if (sessions.length <= keepCount) return;
    const candidates = sessions.slice(0, sessions.length - keepCount);
    for (const s of candidates) {
      if (s.gapFilledAt != null) {
        this.db.delete(crawlSessions).where(eq(crawlSessions.id, s.id)).run();
      }
    }
  }

  getActiveHistoryJob(accountId: string, groupId: string): HistoryJobRecord | undefined {
    const row = this.db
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
      .limit(1)
      .get();
    return mapHistoryJobRow(row as unknown as Record<string, unknown> | undefined);
  }

  enqueueHistoryJob(accountId: string, groupId: string, requestCount: number, requestedPages = 1): HistoryJobRecord {
    const now = Math.floor(Date.now() / 1000);
    const existing = this.getActiveHistoryJob(accountId, groupId);
    if (existing) return existing;

    const cursorMid = this.oldestMessageId(accountId, groupId) || '0';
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
    let jobId: number | undefined;
    const txFn = this.sqlite.transaction(() => {
      const row = this.db
        .select({ id: historyJobs.id })
        .from(historyJobs)
        .where(and(eq(historyJobs.accountId, accountId), eq(historyJobs.status, 'queued')))
        .orderBy(
          sql`CASE WHEN ${historyJobs.jobKind} = 'catchup' THEN 0 ELSE 1 END`,
          asc(historyJobs.createdAt),
          asc(historyJobs.id),
        )
        .limit(1)
        .get();
      if (!row) return;
      jobId = row.id;
      this.db
        .update(historyJobs)
        .set({
          status: 'running',
          startedAt: sql`coalesce(${historyJobs.startedAt}, ${now})`,
          finishedAt: null,
          error: null,
          updatedAt: now,
        })
        .where(eq(historyJobs.id, row.id))
        .run();
    });
    txFn.immediate();
    return jobId != null ? this.getHistoryJob(jobId) : undefined;
  }

  completeHistoryJob(
    id: number,
    patch: { fetchedCount: number; savedCount: number; exhausted: boolean; cursorMid?: string; error?: string },
  ): HistoryJobRecord | undefined {
    const now = Math.floor(Date.now() / 1000);
    const status = patch.error ? 'failed' : 'succeeded';
    this.db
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
      .run();
    return this.getHistoryJob(id);
  }

  failHistoryJob(id: number, error: string): HistoryJobRecord | undefined {
    const now = Math.floor(Date.now() / 1000);
    this.db
      .update(historyJobs)
      .set({ status: 'failed', error, finishedAt: now, updatedAt: now })
      .where(eq(historyJobs.id, id))
      .run();
    return this.getHistoryJob(id);
  }

  getHistoryJob(id: number): HistoryJobRecord | undefined {
    const row = this.db
      .select()
      .from(historyJobs)
      .where(eq(historyJobs.id, id))
      .limit(1)
      .get();
    return mapHistoryJobRow(row as unknown as Record<string, unknown> | undefined);
  }

  listRecentHistoryJobs(sinceUpdatedAt?: number): HistoryJobRecord[] {
    const rows = this.db
      .select()
      .from(historyJobs)
      .where(gt(historyJobs.updatedAt, sinceUpdatedAt ?? 0))
      .orderBy(asc(historyJobs.updatedAt), asc(historyJobs.id))
      .all();
    return rows
      .map((row) => mapHistoryJobRow(row as unknown as Record<string, unknown>))
      .filter((row): row is HistoryJobRecord => Boolean(row));
  }

  updateHistoryJobCursor(id: number, cursorMid: string): void {
    const now = Math.floor(Date.now() / 1000);
    this.db
      .update(historyJobs)
      .set({ cursorMid, updatedAt: now })
      .where(eq(historyJobs.id, id))
      .run();
  }

  resetRunningJobs(accountId: string): void {
    const now = Math.floor(Date.now() / 1000);
    this.db
      .update(historyJobs)
      .set({ status: 'queued', startedAt: null, updatedAt: now })
      .where(and(eq(historyJobs.accountId, accountId), eq(historyJobs.status, 'running')))
      .run();
  }

  createSession(accountId: string, groupId: string, sessionNewest: string, sessionOldest: string): CrawlSessionRecord {
    const now = Math.floor(Date.now() / 1000);
    const prev = this.latestSession(accountId, groupId);
    // Seal immediately when: first session ever, or first page already covers the gap.
    const gapFilledAt = (!prev || BigInt(sessionOldest) <= BigInt(prev.sessionNewest)) ? now : null;

    const result = this.db
      .insert(crawlSessions)
      .values({ accountId, groupId, sessionNewest, sessionOldest, gapFilledAt, createdAt: now, updatedAt: now })
      .run();
    const row = this.db
      .select()
      .from(crawlSessions)
      .where(eq(crawlSessions.id, Number(result.lastInsertRowid)))
      .get();
    const session = mapCrawlSessionRow(row as unknown as Record<string, unknown>) as CrawlSessionRecord;
    this.pruneOldSessions(accountId, groupId);
    return session;
  }

  updateSessionOldest(sessionId: number, sessionOldest: string): void {
    const now = Math.floor(Date.now() / 1000);
    this.db
      .update(crawlSessions)
      .set({ sessionOldest, updatedAt: now })
      .where(eq(crawlSessions.id, sessionId))
      .run();
  }

  listSessions(accountId: string, groupId: string): CrawlSessionRecord[] {
    const rows = this.db
      .select()
      .from(crawlSessions)
      .where(and(eq(crawlSessions.accountId, accountId), eq(crawlSessions.groupId, groupId)))
      .orderBy(asc(crawlSessions.createdAt), asc(crawlSessions.id))
      .all();
    return rows
      .map((row) => mapCrawlSessionRow(row as unknown as Record<string, unknown>))
      .filter((row): row is CrawlSessionRecord => Boolean(row));
  }

  findGaps(accountId: string, groupId: string): GapRecord[] {
    const sessions = this.listSessions(accountId, groupId);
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

  enqueueCatchupJob(opts: {
    accountId: string;
    groupId: string;
    cursorMid: string;
    targetMid: string;
    sessionId: number;
    requestCount: number;
  }): HistoryJobRecord {
    const existing = this.getActiveCatchupJobForSession(opts.sessionId);
    if (existing) return existing;

    const now = Math.floor(Date.now() / 1000);
    const result = this.db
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
      .run();
    return this.getHistoryJob(Number(result.lastInsertRowid)) as HistoryJobRecord;
  }

  getActiveCatchupJobForSession(sessionId: number): HistoryJobRecord | undefined {
    const row = this.db
      .select()
      .from(historyJobs)
      .where(
        and(
          eq(historyJobs.sessionId, sessionId),
          inArray(historyJobs.status, ['queued', 'running']),
        ),
      )
      .limit(1)
      .get();
    return mapHistoryJobRow(row as unknown as Record<string, unknown> | undefined);
  }

  exportMessages(opts: {
    accountId: string;
    groupId: string;
    from?: number;
    to?: number;
  }): Array<{ messageId: string; messageTime: number | null; senderUid: string | null; senderName: string | null; content: string | null; messageKind: string }> {
    const conditions: (SQL<unknown> | undefined)[] = [
      eq(messages.isDeleted, 0),
      eq(messages.accountId, opts.accountId),
      eq(messages.groupId, opts.groupId),
    ];
    if (opts.from != null) conditions.push(gte(messages.messageTime, opts.from));
    if (opts.to != null) conditions.push(lte(messages.messageTime, opts.to));
    const rows = this.db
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
      .orderBy(asc(messages.messageTime), sql`CAST(${messages.messageId} AS INTEGER) ASC`)
      .all();
    return rows.map((row) => ({
      messageId: String(row.messageId),
      messageTime: row.messageTime != null ? Number(row.messageTime) : null,
      senderUid: row.senderUid != null ? String(row.senderUid) : null,
      senderName: row.senderName != null ? String(row.senderName) : null,
      content: row.content != null ? String(row.content) : null,
      messageKind: String(row.messageKind),
    }));
  }

  findFirstMessageOnDate(accountId: string, groupId: string, date: string): string | undefined {
    const row = this.db
      .select({ messageId: messages.messageId })
      .from(messages)
      .where(and(
        eq(messages.accountId, accountId),
        eq(messages.groupId, groupId),
        eq(messages.isDeleted, 0),
        sql`strftime('%Y-%m-%d', ${messages.messageTime}, 'unixepoch', '+8 hours') = ${date}`,
      ))
      .orderBy(asc(messages.messageTime), sql`CAST(${messages.messageId} AS INTEGER) ASC`)
      .limit(1)
      .get();
    return row?.messageId;
  }

  getKeywordTimeSeries(
    keyword: string,
    period: 'daily' | 'weekly' | 'monthly',
    accountId?: string,
    groupId?: string,
  ): Array<{ label: string; count: number }> {
    const fmt = period === 'daily' ? '%Y-%m-%d' : period === 'weekly' ? '%Y-W%W' : '%Y-%m';
    const bucket = sql<string>`strftime(${fmt}, message_time, 'unixepoch')`;
    const cnt = sql<number>`count(*)`;
    const pattern = `%${keyword.replace(/[%_\\]/g, '\\$&')}%`;
    const conditions: (SQL<unknown> | undefined)[] = [
      eq(messages.isDeleted, 0),
      sql`${messages.content} LIKE ${pattern} ESCAPE '\\'`,
    ];
    if (accountId) conditions.push(eq(messages.accountId, accountId));
    if (groupId) conditions.push(eq(messages.groupId, groupId));
    return this.db
      .select({ label: bucket, count: cnt })
      .from(messages)
      .where(and(...conditions))
      .groupBy(bucket)
      .orderBy(asc(bucket))
      .all()
      .filter((row) => row.label !== null)
      .map((row) => ({ label: String(row.label), count: Number(row.count) }));
  }

  listHistoryJobsAdmin(opts: {
    accountId?: string;
    status?: string;
    limit?: number;
    offset?: number;
  }): { jobs: Array<HistoryJobRecord & { groupName?: string; accountLabel?: string }>; total: number } {
    const lim = Math.min(opts.limit ?? 50, 200);
    const off = opts.offset ?? 0;
    const conditions: (SQL<unknown> | undefined)[] = [];
    if (opts.accountId) conditions.push(eq(historyJobs.accountId, opts.accountId));
    if (opts.status && opts.status !== 'all') conditions.push(eq(historyJobs.status, opts.status as HistoryJobStatus));
    const where = conditions.length ? and(...conditions) : undefined;
    const cnt = sql<number>`count(*)`;
    const totalRow = this.db.select({ cnt }).from(historyJobs).where(where).get();
    const total = Number(totalRow?.cnt ?? 0);
    const rows = this.db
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
      .all();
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

  getMessageTimeSeries(
    period: 'daily' | 'weekly' | 'monthly',
    accountId?: string,
    groupId?: string,
  ): Array<{ label: string; count: number }> {
    const fmt = period === 'daily' ? '%Y-%m-%d' : period === 'weekly' ? '%Y-W%W' : '%Y-%m';
    const bucket = sql<string>`strftime(${fmt}, message_time, 'unixepoch')`;
    const cnt = sql<number>`count(*)`;
    const conditions: (SQL<unknown> | undefined)[] = [eq(messages.isDeleted, 0)];
    if (accountId) conditions.push(eq(messages.accountId, accountId));
    if (groupId) conditions.push(eq(messages.groupId, groupId));
    return this.db
      .select({ label: bucket, count: cnt })
      .from(messages)
      .where(and(...conditions))
      .groupBy(bucket)
      .orderBy(asc(bucket))
      .all()
      .filter((row) => row.label !== null)
      .map((row) => ({ label: String(row.label), count: Number(row.count) }));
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
      .orderBy(desc(messages.messageTime), sql`CAST(${messages.messageId} AS INTEGER) DESC`)
      .limit(query.limit)
      .as('selected');

    const rows = this.db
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
      .orderBy(asc(selected.messageTime), sql`CAST(${selected.messageId} AS INTEGER) ASC`)
      .all() as Array<Record<string, unknown>>;

    return this.hydrateMessageRows(rows);
  }

  messageContext(query: MessageContextQuery): Array<Record<string, unknown>> {
    const before = Math.max(0, query.before ?? 30);
    const after = Math.max(0, query.after ?? 30);
    const target = this.db
      .select({
        accountId: messages.accountId,
        groupId: messages.groupId,
        messageId: messages.messageId,
        messageTime: messages.messageTime,
      })
      .from(messages)
      .where(and(eq(messages.accountId, query.accountId), eq(messages.groupId, query.groupId), eq(messages.messageId, query.messageId)))
      .limit(1)
      .get();
    if (!target) return [];

    const t = target.messageTime ?? 0;
    const mid = query.messageId;
    const base = and(eq(messages.accountId, query.accountId), eq(messages.groupId, query.groupId), eq(messages.isDeleted, 0))!;

    const older = this.queryMessages(
      and(base, or(
        lt(messages.messageTime, t),
        and(eq(messages.messageTime, t), lte(sql`CAST(${messages.messageId} AS INTEGER)`, sql`CAST(${mid} AS INTEGER)`)),
      ))!,
      true, before + 1,
    ).reverse();

    const newer = this.queryMessages(
      and(base, or(
        gt(messages.messageTime, t),
        and(eq(messages.messageTime, t), gt(sql`CAST(${messages.messageId} AS INTEGER)`, sql`CAST(${mid} AS INTEGER)`)),
      ))!,
      false, after,
    );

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
    const base = and(eq(messages.accountId, query.accountId), eq(messages.groupId, query.groupId), eq(messages.isDeleted, 0))!;

    if (query.beforeMessageId) {
      const cursor = this.db
        .select({ messageTime: messages.messageTime })
        .from(messages)
        .where(and(eq(messages.accountId, query.accountId), eq(messages.groupId, query.groupId), eq(messages.messageId, query.beforeMessageId)))
        .limit(1)
        .get();
      if (!cursor) return [];
      const t = cursor.messageTime ?? 0;
      return this.hydrateMessageRows(this.queryMessages(
        and(base, or(
          lt(messages.messageTime, t),
          and(eq(messages.messageTime, t), lt(sql`CAST(${messages.messageId} AS INTEGER)`, sql`CAST(${query.beforeMessageId} AS INTEGER)`)),
        ))!,
        true, limit,
      ).reverse());
    }

    if (query.afterMessageId) {
      const cursor = this.db
        .select({ messageTime: messages.messageTime })
        .from(messages)
        .where(and(eq(messages.accountId, query.accountId), eq(messages.groupId, query.groupId), eq(messages.messageId, query.afterMessageId)))
        .limit(1)
        .get();
      if (!cursor) return [];
      const t = cursor.messageTime ?? 0;
      return this.hydrateMessageRows(this.queryMessages(
        and(base, or(
          gt(messages.messageTime, t),
          and(eq(messages.messageTime, t), gt(sql`CAST(${messages.messageId} AS INTEGER)`, sql`CAST(${query.afterMessageId} AS INTEGER)`)),
        ))!,
        false, limit,
      ));
    }

    return this.hydrateMessageRows(this.queryMessages(base, true, limit).reverse());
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
    const untracked = this.db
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
      .all();

    let deleted = 0;
    for (const row of untracked) {
      const raw = row.rawJson ? this.safeParseJson(row.rawJson) : undefined;
      const type = typeof raw === 'object' && raw !== null && 'type' in raw ? Number((raw as { type?: unknown }).type) : undefined;
      if (type === 2) continue;
      const result = this.db
        .delete(groups)
        .where(and(eq(groups.accountId, row.accountId), eq(groups.groupId, row.groupId)))
        .run();
      deleted += Number(result.changes || 0);
    }
    return deleted;
  }

  private assetsForRows(rows: Array<Record<string, unknown>>): Map<string, Array<Record<string, unknown>>> {
    const grouped = new Map<string, Array<Record<string, unknown>>>();
    const chunkSize = 150;
    for (let start = 0; start < rows.length; start += chunkSize) {
      const chunk = rows.slice(start, start + chunkSize);
      const conditions = chunk.map((row) =>
        and(
          eq(messageAssets.accountId, String(row.accountId)),
          eq(messageAssets.groupId, String(row.groupId)),
          eq(messageAssets.messageId, String(row.messageId)),
        )!
      );
      const assets = this.db
        .select({
          accountId: messageAssets.accountId,
          groupId: messageAssets.groupId,
          messageId: messageAssets.messageId,
          assetType: messageAssets.assetType,
          assetKey: messageAssets.assetKey,
          url: messageAssets.url,
          title: messageAssets.title,
        })
        .from(messageAssets)
        .where(or(...conditions))
        .orderBy(asc(messageAssets.assetType), asc(messageAssets.id))
        .all() as Array<Record<string, unknown>>;
      for (const asset of assets) {
        const key = this.messageKey(asset);
        const bucket = grouped.get(key) ?? [];
        bucket.push(asset);
        grouped.set(key, bucket);
      }
    }
    return grouped;
  }

  private queryMessages(where: SQL<unknown>, orderDesc: boolean, limit: number): Array<Record<string, unknown>> {
    const order = orderDesc
      ? [desc(messages.messageTime), sql`CAST(${messages.messageId} AS INTEGER) DESC`]
      : [asc(messages.messageTime), sql`CAST(${messages.messageId} AS INTEGER) ASC`];
    return this.db
      .select({
        accountId: messages.accountId,
        groupId: messages.groupId,
        groupName: groups.name,
        messageId: messages.messageId,
        messageTime: messages.messageTime,
        senderUid: messages.senderUid,
        senderName: sql<string | null>`coalesce(${messages.senderName}, ${users.screenName})`,
        senderAvatarUrl: users.avatarUrl,
        senderProfileUrl: users.profileUrl,
        content: messages.content,
        messageType: messages.messageType,
        subType: messages.subType,
        mediaType: messages.mediaType,
        recallStatus: messages.recallStatus,
        isSystem: messages.isSystem,
        messageKind: messages.messageKind,
        rawJson: messages.rawJson,
      })
      .from(messages)
      .leftJoin(groups, and(eq(groups.accountId, messages.accountId), eq(groups.groupId, messages.groupId)))
      .leftJoin(users, and(eq(users.accountId, messages.accountId), eq(users.uid, messages.senderUid)))
      .where(where)
      .orderBy(...order)
      .limit(limit)
      .all() as Array<Record<string, unknown>>;
  }

  private messageKey(row: Record<string, unknown>): string {
    return `${row.accountId}:${row.groupId}:${row.messageId}`;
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
