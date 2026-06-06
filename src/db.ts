import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { classifyMessage, type MessageKind } from './message-classifier.js';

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

interface ParsedSearchQuery {
  senderTerms: string[];
  textTerms: string[];
}

export class ChatDatabase {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  upsertAccount(account: StoredAccount): void {
    this.db.prepare(`
      INSERT INTO accounts (
        account_id, config_id, label, profile_dir, uid, screen_name, avatar_url, enabled, raw_json, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch())
      ON CONFLICT(account_id) DO UPDATE SET
        config_id = COALESCE(excluded.config_id, accounts.config_id),
        label = COALESCE(excluded.label, accounts.label),
        profile_dir = excluded.profile_dir,
        uid = COALESCE(excluded.uid, accounts.uid),
        screen_name = COALESCE(excluded.screen_name, accounts.screen_name),
        avatar_url = COALESCE(excluded.avatar_url, accounts.avatar_url),
        enabled = excluded.enabled,
        raw_json = COALESCE(excluded.raw_json, accounts.raw_json),
        updated_at = unixepoch()
    `).run(
      account.accountId,
      account.configId ?? null,
      account.label ?? null,
      account.profileDir,
      account.uid ?? null,
      account.screenName ?? null,
      account.avatarUrl ?? null,
      account.enabled === false ? 0 : 1,
      account.rawJson == null ? null : JSON.stringify(account.rawJson),
    );
  }

  updateAccountCookies(accountId: string, cookies: unknown): void {
    this.db.prepare(`
      UPDATE accounts
      SET cookies_json = ?, updated_at = unixepoch()
      WHERE account_id = ?
    `).run(JSON.stringify(cookies), accountId);
  }

  listAccounts(): Array<Record<string, unknown>> {
    return this.db.prepare(`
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
    `).all();
  }

  getAccount(accountId: string): Record<string, unknown> | undefined {
    return this.db.prepare(`
      SELECT account_id AS accountId, config_id AS configId, label, profile_dir AS profileDir, uid, screen_name AS screenName,
        avatar_url AS avatarUrl, enabled, cookies_json AS cookiesJson
      FROM accounts
      WHERE account_id = ?
    `).get(accountId) as Record<string, unknown> | undefined;
  }

  getAccountByConfigId(configId: string): Record<string, unknown> | undefined {
    return this.db.prepare(`
      SELECT account_id AS accountId, config_id AS configId
      FROM accounts
      WHERE config_id = ?
    `).get(configId) as Record<string, unknown> | undefined;
  }

  renameAccount(oldId: string, newId: string): void {
    if (oldId === newId) return;
    this.db.exec('BEGIN TRANSACTION');
    try {
      for (const table of ['groups', 'messages', 'users', 'message_assets', 'crawl_state']) {
        this.db.prepare(`UPDATE ${table} SET account_id = ? WHERE account_id = ?`).run(newId, oldId);
      }
      this.db.prepare('UPDATE accounts SET account_id = ? WHERE account_id = ?').run(newId, oldId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  upsertGroup(accountId: string, groupId: string, name: string, rawJson?: unknown, tracked = true): void {
    this.db.prepare(`
      INSERT INTO groups (account_id, group_id, name, tracked, raw_json, updated_at)
      VALUES (?, ?, ?, ?, ?, unixepoch())
      ON CONFLICT(account_id, group_id) DO UPDATE SET
        name = excluded.name,
        tracked = CASE WHEN excluded.tracked = 1 THEN 1 ELSE groups.tracked END,
        raw_json = COALESCE(excluded.raw_json, groups.raw_json),
        updated_at = unixepoch()
    `).run(accountId, groupId, name, tracked ? 1 : 0, rawJson == null ? null : JSON.stringify(rawJson));
  }

  setGroupTracked(accountId: string, groupId: string, tracked: boolean): void {
    this.db.prepare(`
      UPDATE groups
      SET tracked = ?, updated_at = unixepoch()
      WHERE account_id = ? AND group_id = ?
    `).run(tracked ? 1 : 0, accountId, groupId);
  }

  listGroups(accountId?: string): Array<Record<string, unknown>> {
    const where = accountId ? 'WHERE g.account_id = ?' : '';
    const args = accountId ? [accountId] : [];
    return this.db.prepare(`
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
      LEFT JOIN messages m ON m.account_id = g.account_id AND m.group_id = g.group_id
      LEFT JOIN crawl_state s ON s.account_id = g.account_id AND s.group_id = g.group_id
      ${where}
      GROUP BY g.account_id, g.group_id
      ORDER BY g.name
    `).all(...args);
  }

  listGroupRealtimeStates(accountId?: string): GroupRealtimeState[] {
    const where = accountId ? 'WHERE g.account_id = ?' : '';
    const args = accountId ? [accountId] : [];
    return this.db.prepare(`
      SELECT
        g.account_id AS accountId,
        g.group_id AS groupId,
        COUNT(m.message_id) AS messageCount,
        MAX(m.message_time) AS lastMessageTime,
        (
          SELECT m2.message_id
          FROM messages m2
          WHERE m2.account_id = g.account_id AND m2.group_id = g.group_id
          ORDER BY m2.message_time DESC, CAST(m2.message_id AS INTEGER) DESC
          LIMIT 1
        ) AS newestMessageId
      FROM groups g
      LEFT JOIN messages m ON m.account_id = g.account_id AND m.group_id = g.group_id
      ${where}
      GROUP BY g.account_id, g.group_id
      ORDER BY g.account_id, g.group_id
    `).all(...args).map((row) => ({
      accountId: String(row.accountId),
      groupId: String(row.groupId),
      newestMessageId: row.newestMessageId == null ? undefined : String(row.newestMessageId),
      lastMessageTime: row.lastMessageTime == null ? undefined : Number(row.lastMessageTime),
      messageCount: Number(row.messageCount || 0),
    }));
  }

  trackedGroups(accountId: string): Array<{ accountId: string; groupId: string; name: string }> {
    return this.db.prepare(`
      SELECT account_id AS accountId, group_id AS groupId, name
      FROM groups
      WHERE account_id = ? AND tracked = 1
      ORDER BY name
    `).all(accountId) as Array<{ accountId: string; groupId: string; name: string }>;
  }

  upsertUser(user: StoredUser): void {
    this.db.prepare(`
      INSERT INTO users (account_id, uid, screen_name, profile_url, avatar_url, raw_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, unixepoch())
      ON CONFLICT(account_id, uid) DO UPDATE SET
        screen_name = COALESCE(excluded.screen_name, users.screen_name),
        profile_url = COALESCE(excluded.profile_url, users.profile_url),
        avatar_url = COALESCE(excluded.avatar_url, users.avatar_url),
        raw_json = excluded.raw_json,
        updated_at = unixepoch()
    `).run(user.accountId, user.uid, user.screenName ?? null, user.profileUrl ?? null, user.avatarUrl ?? null, JSON.stringify(user.rawJson));
  }

  upsertMessage(message: StoredMessage): boolean {
    const classification = classifyMessage(message);
    const isSystem = message.isSystem ?? classification.isSystem;
    const messageKind = message.messageKind ?? classification.messageKind;
    const result = this.db.prepare(`
      INSERT INTO messages (
        account_id, group_id, message_id, message_time, sender_uid, sender_name, content,
        message_type, sub_type, media_type, recall_status, is_system, message_kind, raw_json, inserted_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch(), unixepoch())
      ON CONFLICT(account_id, group_id, message_id) DO UPDATE SET
        message_time = excluded.message_time,
        sender_uid = excluded.sender_uid,
        sender_name = excluded.sender_name,
        content = excluded.content,
        message_type = excluded.message_type,
        sub_type = excluded.sub_type,
        media_type = excluded.media_type,
        recall_status = excluded.recall_status,
        is_system = excluded.is_system,
        message_kind = excluded.message_kind,
        raw_json = excluded.raw_json,
        updated_at = unixepoch()
    `).run(
      message.accountId,
      message.groupId,
      message.messageId,
      message.messageTime ?? null,
      message.senderUid ?? null,
      message.senderName ?? null,
      message.content ?? null,
      message.messageType ?? null,
      message.subType ?? null,
      message.mediaType ?? null,
      message.recallStatus ?? null,
      isSystem ? 1 : 0,
      messageKind,
      JSON.stringify(message.rawJson),
    );

    return result.changes > 0;
  }

  listBrokenFidAssets(): Array<{ accountId: string; groupId: string; messageId: string; assetKey: string }> {
    return this.db.prepare(`
      SELECT account_id AS accountId, group_id AS groupId, message_id AS messageId, asset_key AS assetKey
      FROM message_assets
      WHERE asset_type = 'fid' AND (url IS NULL OR url = '')
      ORDER BY message_id DESC
    `).all() as Array<{ accountId: string; groupId: string; messageId: string; assetKey: string }>;
  }

  getCachedAsset(cacheKey: string): CachedAsset | undefined {
    const now = Math.floor(Date.now() / 1000);
    const row = this.db.prepare(`
      SELECT content_type AS contentType, data, expires_at AS expiresAt
      FROM proxy_cache WHERE cache_key = ? AND expires_at > ?
    `).get(cacheKey, now) as { contentType: string; data: Buffer; expiresAt: number } | undefined;
    if (!row) return undefined;
    return { contentType: row.contentType, data: row.data, expiresAt: row.expiresAt };
  }

  setCachedAsset(cacheKey: string, entry: CachedAsset): void {
    this.db.prepare(`
      INSERT INTO proxy_cache (cache_key, content_type, data, expires_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET
        content_type = excluded.content_type,
        data = excluded.data,
        expires_at = excluded.expires_at
    `).run(cacheKey, entry.contentType, entry.data, Math.floor(entry.expiresAt / 1000));
  }

  evictExpiredCachedAssets(): number {
    const now = Math.floor(Date.now() / 1000);
    const result = this.db.prepare('DELETE FROM proxy_cache WHERE expires_at <= ?').run(now);
    return Number(result.changes || 0);
  }

  upsertUserProfile(profile: StoredUserProfile): void {
    const now = Math.floor(Date.now() / 1000);
    this.db.prepare(`
      INSERT INTO user_profiles (
        uid, screen_name, gender, birthday, location, education, work_experience,
        sunshine_credit, registered_at, statuses_count, friends_count, followers_count,
        description, profile_url, avatar_url, avatar_hd_url,
        weibo_level, member_level, verified, verified_type, verified_reason,
        raw_json, scraped_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(uid) DO UPDATE SET
        screen_name     = COALESCE(excluded.screen_name,     user_profiles.screen_name),
        gender          = COALESCE(excluded.gender,          user_profiles.gender),
        birthday        = COALESCE(excluded.birthday,        user_profiles.birthday),
        location        = COALESCE(excluded.location,        user_profiles.location),
        education       = COALESCE(excluded.education,       user_profiles.education),
        work_experience = COALESCE(excluded.work_experience, user_profiles.work_experience),
        sunshine_credit = COALESCE(excluded.sunshine_credit, user_profiles.sunshine_credit),
        registered_at   = COALESCE(excluded.registered_at,   user_profiles.registered_at),
        statuses_count  = COALESCE(excluded.statuses_count,  user_profiles.statuses_count),
        friends_count   = COALESCE(excluded.friends_count,   user_profiles.friends_count),
        followers_count = COALESCE(excluded.followers_count, user_profiles.followers_count),
        description     = COALESCE(excluded.description,     user_profiles.description),
        profile_url     = COALESCE(excluded.profile_url,     user_profiles.profile_url),
        avatar_url      = COALESCE(excluded.avatar_url,      user_profiles.avatar_url),
        avatar_hd_url   = COALESCE(excluded.avatar_hd_url,   user_profiles.avatar_hd_url),
        weibo_level     = COALESCE(excluded.weibo_level,     user_profiles.weibo_level),
        member_level    = COALESCE(excluded.member_level,    user_profiles.member_level),
        verified        = COALESCE(excluded.verified,        user_profiles.verified),
        verified_type   = COALESCE(excluded.verified_type,   user_profiles.verified_type),
        verified_reason = COALESCE(excluded.verified_reason, user_profiles.verified_reason),
        raw_json        = COALESCE(excluded.raw_json,        user_profiles.raw_json),
        scraped_at      = excluded.scraped_at,
        updated_at      = excluded.updated_at
    `).run(
      profile.uid,
      profile.screenName ?? null,
      profile.gender ?? null,
      profile.birthday ?? null,
      profile.location ?? null,
      profile.education ?? null,
      profile.workExperience ?? null,
      profile.sunshineCredit ?? null,
      profile.registeredAt ?? null,
      profile.statusesCount ?? null,
      profile.friendsCount ?? null,
      profile.followersCount ?? null,
      profile.description ?? null,
      profile.profileUrl ?? null,
      profile.avatarUrl ?? null,
      profile.avatarHdUrl ?? null,
      profile.weiboLevel ?? null,
      profile.memberLevel ?? null,
      profile.verified ?? null,
      profile.verifiedType ?? null,
      profile.verifiedReason ?? null,
      profile.rawJson == null ? null : JSON.stringify(profile.rawJson),
      now, now,
    );
  }

  getUserProfile(uid: string): Record<string, unknown> | undefined {
    return this.db.prepare(`
      SELECT uid, screen_name AS screenName, gender, birthday, location,
        education, work_experience AS workExperience, sunshine_credit AS sunshineCredit,
        registered_at AS registeredAt, statuses_count AS statusesCount,
        friends_count AS friendsCount, followers_count AS followersCount,
        description, profile_url AS profileUrl, avatar_url AS avatarUrl,
        avatar_hd_url AS avatarHdUrl, weibo_level AS weiboLevel,
        member_level AS memberLevel, verified, verified_type AS verifiedType,
        verified_reason AS verifiedReason, scraped_at AS scrapedAt, updated_at AS updatedAt
      FROM user_profiles WHERE uid = ?
    `).get(uid) as Record<string, unknown> | undefined;
  }

  countUserProfiles(options: { groupId?: string; accountId?: string } = {}): number {
    const { groupId, accountId } = options;
    if (groupId && accountId) {
      const row = this.db.prepare(
        'SELECT COUNT(*) AS cnt FROM group_members gm JOIN user_profiles p ON p.uid = gm.uid WHERE gm.account_id = ? AND gm.group_id = ?',
      ).get(accountId, groupId) as { cnt: number };
      return Number(row.cnt);
    }
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM user_profiles').get() as { cnt: number };
    return Number(row.cnt);
  }

  listUserProfiles(options: { groupId?: string; accountId?: string; limit?: number; offset?: number } = {}): Array<Record<string, unknown>> {
    const { groupId, accountId, limit = 200, offset = 0 } = options;
    if (groupId && accountId) {
      return this.db.prepare(`
        SELECT p.uid, p.screen_name AS screenName, p.gender, p.birthday, p.location,
          p.education, p.work_experience AS workExperience, p.sunshine_credit AS sunshineCredit,
          p.registered_at AS registeredAt, p.statuses_count AS statusesCount,
          p.friends_count AS friendsCount, p.followers_count AS followersCount,
          p.description, p.profile_url AS profileUrl, p.avatar_url AS avatarUrl,
          p.avatar_hd_url AS avatarHdUrl, p.weibo_level AS weiboLevel,
          p.member_level AS memberLevel, p.verified, p.verified_type AS verifiedType,
          p.verified_reason AS verifiedReason, p.scraped_at AS scrapedAt
        FROM group_members gm
        JOIN user_profiles p ON p.uid = gm.uid
        WHERE gm.account_id = ? AND gm.group_id = ?
        ORDER BY gm.last_seen_at DESC
        LIMIT ? OFFSET ?
      `).all(accountId, groupId, limit, offset) as Array<Record<string, unknown>>;
    }
    return this.db.prepare(`
      SELECT uid, screen_name AS screenName, gender, birthday, location,
        education, work_experience AS workExperience, sunshine_credit AS sunshineCredit,
        registered_at AS registeredAt, statuses_count AS statusesCount,
        friends_count AS friendsCount, followers_count AS followersCount,
        description, profile_url AS profileUrl, avatar_url AS avatarUrl,
        avatar_hd_url AS avatarHdUrl, weibo_level AS weiboLevel,
        member_level AS memberLevel, verified, verified_type AS verifiedType,
        verified_reason AS verifiedReason, scraped_at AS scrapedAt
      FROM user_profiles
      ORDER BY updated_at DESC
      LIMIT ? OFFSET ?
    `).all(limit, offset) as Array<Record<string, unknown>>;
  }

  upsertGroupMember(accountId: string, groupId: string, uid: string): void {
    const now = Math.floor(Date.now() / 1000);
    this.db.prepare(`
      INSERT INTO group_members (account_id, group_id, uid, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(account_id, group_id, uid) DO UPDATE SET last_seen_at = excluded.last_seen_at
    `).run(accountId, groupId, uid, now, now);
  }

  getGroupMemberCount(accountId: string, groupId: string): number {
    const row = this.db.prepare(
      'SELECT COUNT(*) AS cnt FROM group_members WHERE account_id = ? AND group_id = ?',
    ).get(accountId, groupId) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  listGroupMemberUids(accountId: string, groupId: string): string[] {
    return (this.db.prepare(
      'SELECT uid FROM group_members WHERE account_id = ? AND group_id = ? ORDER BY last_seen_at DESC',
    ).all(accountId, groupId) as Array<{ uid: string }>).map((r) => r.uid);
  }

  listUidsNeedingProfileScrape(accountId: string, groupId: string, staleBefore: number): string[] {
    const staleTs = Math.floor(staleBefore / 1000);
    return (this.db.prepare(`
      SELECT gm.uid FROM group_members gm
      LEFT JOIN user_profiles p ON p.uid = gm.uid
      WHERE gm.account_id = ? AND gm.group_id = ?
        AND (p.uid IS NULL OR p.scraped_at < ?)
      ORDER BY gm.last_seen_at DESC
    `).all(accountId, groupId, staleTs) as Array<{ uid: string }>).map((r) => r.uid);
  }

  upsertAsset(asset: StoredAsset): void {
    this.db.prepare(`
      INSERT INTO message_assets (account_id, group_id, message_id, asset_type, asset_key, url, title, raw_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, unixepoch())
      ON CONFLICT(account_id, group_id, message_id, asset_type, asset_key) DO UPDATE SET
        url = COALESCE(excluded.url, message_assets.url),
        title = COALESCE(excluded.title, message_assets.title),
        raw_json = COALESCE(excluded.raw_json, message_assets.raw_json),
        updated_at = unixepoch()
    `).run(
      asset.accountId,
      asset.groupId,
      asset.messageId,
      asset.assetType,
      asset.assetKey,
      asset.url ?? null,
      asset.title ?? null,
      asset.rawJson == null ? null : JSON.stringify(asset.rawJson),
    );
  }

  updateState(accountId: string, groupId: string, patch: { newestMid?: string; oldestMid?: string; lastHistoryAt?: number; lastPollAt?: number }): void {
    this.db.prepare(`
      INSERT INTO crawl_state (account_id, group_id, newest_mid, oldest_mid, last_history_at, last_poll_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, unixepoch())
      ON CONFLICT(account_id, group_id) DO UPDATE SET
        newest_mid = COALESCE(excluded.newest_mid, crawl_state.newest_mid),
        oldest_mid = COALESCE(excluded.oldest_mid, crawl_state.oldest_mid),
        last_history_at = COALESCE(excluded.last_history_at, crawl_state.last_history_at),
        last_poll_at = COALESCE(excluded.last_poll_at, crawl_state.last_poll_at),
        updated_at = unixepoch()
    `).run(accountId, groupId, patch.newestMid ?? null, patch.oldestMid ?? null, patch.lastHistoryAt ?? null, patch.lastPollAt ?? null);
  }

  getState(accountId: string, groupId: string): { newestMid?: string; oldestMid?: string } {
    const row = this.db.prepare('SELECT newest_mid, oldest_mid FROM crawl_state WHERE account_id = ? AND group_id = ?').get(accountId, groupId) as
      | { newest_mid: string | null; oldest_mid: string | null }
      | undefined;
    return { newestMid: row?.newest_mid ?? undefined, oldestMid: row?.oldest_mid ?? undefined };
  }

  getAdminStats(): { trackedGroups: number; totalMessages: number; scrapedUsers: number; totalMembers: number } {
    const groups = this.db.prepare('SELECT COUNT(*) AS cnt FROM chat_groups WHERE tracked = 1').get() as { cnt: number };
    const messages = this.db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number };
    const users = this.db.prepare('SELECT COUNT(*) AS cnt FROM user_profiles').get() as { cnt: number };
    const members = this.db.prepare('SELECT COUNT(*) AS cnt FROM group_members').get() as { cnt: number };
    return {
      trackedGroups: Number(groups.cnt),
      totalMessages: Number(messages.cnt),
      scrapedUsers: Number(users.cnt),
      totalMembers: Number(members.cnt),
    };
  }

  oldestMessageId(accountId: string, groupId: string): string | undefined {
    const row = this.db.prepare(`
      SELECT message_id AS messageId
      FROM messages
      WHERE account_id = ? AND group_id = ?
      ORDER BY message_time ASC, CAST(message_id AS INTEGER) ASC
      LIMIT 1
    `).get(accountId, groupId) as { messageId?: string } | undefined;
    return row?.messageId;
  }

  listMessages(query: MessageQuery): Array<Record<string, unknown>> {
    const filters: string[] = [];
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
    const rows = this.db.prepare(`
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
    const target = this.db.prepare(`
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
      WHERE account_id = ? AND group_id = ?
        AND (message_time < ? OR (message_time = ? AND CAST(message_id AS INTEGER) <= CAST(? AS INTEGER)))
      ORDER BY message_time DESC, CAST(message_id AS INTEGER) DESC
      LIMIT ?
    `, [query.accountId, query.groupId, target.messageTime ?? 0, target.messageTime ?? 0, query.messageId, before + 1]).reverse();

    const newer = this.selectMessageRows(`
      SELECT *
      FROM messages
      WHERE account_id = ? AND group_id = ?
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
      const cursor = this.db.prepare(`
        SELECT message_time AS messageTime
        FROM messages
        WHERE account_id = ? AND group_id = ? AND message_id = ?
      `).get(query.accountId, query.groupId, query.beforeMessageId) as { messageTime: number | null } | undefined;
      if (!cursor) return [];
      const rows = this.selectMessageRows(`
        SELECT *
        FROM messages
        WHERE account_id = ? AND group_id = ?
          AND (message_time < ? OR (message_time = ? AND CAST(message_id AS INTEGER) < CAST(? AS INTEGER)))
        ORDER BY message_time DESC, CAST(message_id AS INTEGER) DESC
        LIMIT ?
      `, [query.accountId, query.groupId, cursor.messageTime ?? 0, cursor.messageTime ?? 0, query.beforeMessageId, limit]).reverse();
      return this.hydrateMessageRows(rows);
    }

    if (query.afterMessageId) {
      const cursor = this.db.prepare(`
        SELECT message_time AS messageTime
        FROM messages
        WHERE account_id = ? AND group_id = ? AND message_id = ?
      `).get(query.accountId, query.groupId, query.afterMessageId) as { messageTime: number | null } | undefined;
      if (!cursor) return [];
      const rows = this.selectMessageRows(`
        SELECT *
        FROM messages
        WHERE account_id = ? AND group_id = ?
          AND (message_time > ? OR (message_time = ? AND CAST(message_id AS INTEGER) > CAST(? AS INTEGER)))
        ORDER BY message_time ASC, CAST(message_id AS INTEGER) ASC
        LIMIT ?
      `, [query.accountId, query.groupId, cursor.messageTime ?? 0, cursor.messageTime ?? 0, query.afterMessageId, limit]);
      return this.hydrateMessageRows(rows);
    }

    const rows = this.selectMessageRows(`
      SELECT *
      FROM messages
      WHERE account_id = ? AND group_id = ?
      ORDER BY message_time DESC, CAST(message_id AS INTEGER) DESC
      LIMIT ?
    `, [query.accountId, query.groupId, limit]).reverse();
    return this.hydrateMessageRows(rows);
  }

  deleteMessages(accountId: string, groupId?: string): number {
    const messageWhere = groupId ? 'account_id = ? AND group_id = ?' : 'account_id = ?';
    const args = groupId ? [accountId, groupId] : [accountId];
    const assetResult = this.db.prepare(`DELETE FROM message_assets WHERE ${messageWhere}`).run(...args);
    const messageResult = this.db.prepare(`DELETE FROM messages WHERE ${messageWhere}`).run(...args);
    if (groupId) {
      this.db.prepare('DELETE FROM crawl_state WHERE account_id = ? AND group_id = ?').run(accountId, groupId);
    } else {
      this.db.prepare('DELETE FROM crawl_state WHERE account_id = ?').run(accountId);
    }
    return Number(messageResult.changes || assetResult.changes || 0);
  }

  pruneNonGroupConversations(accountId: string): number {
    const rows = this.db.prepare(`
      SELECT g.account_id AS accountId, g.group_id AS groupId, g.raw_json AS rawJson
      FROM groups g
      WHERE g.account_id = ? AND g.tracked = 0
        AND NOT EXISTS (
          SELECT 1 FROM messages m
          WHERE m.account_id = g.account_id AND m.group_id = g.group_id
        )
    `).all(accountId) as Array<{ accountId: string; groupId: string; rawJson: string | null }>;

    let deleted = 0;
    for (const row of rows) {
      const raw = row.rawJson ? this.safeParseJson(row.rawJson) : undefined;
      const type = typeof raw === 'object' && raw !== null && 'type' in raw ? Number((raw as { type?: unknown }).type) : undefined;
      if (type === 2) continue;
      const result = this.db.prepare('DELETE FROM groups WHERE account_id = ? AND group_id = ?').run(row.accountId, row.groupId);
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
      const assets = this.db.prepare(`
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

  private selectMessageRows(sql: string, args: Array<string | number>): Array<Record<string, unknown>> {
    return this.db.prepare(`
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
      FROM (${sql}) m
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

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        account_id TEXT PRIMARY KEY,
        label TEXT,
        profile_dir TEXT NOT NULL,
        uid TEXT,
        screen_name TEXT,
        avatar_url TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        raw_json TEXT,
        cookies_json TEXT,
        updated_at INTEGER NOT NULL
      );
    `);
    this.ensureColumn('accounts', 'cookies_json', 'TEXT');
    this.ensureColumn('accounts', 'config_id', 'TEXT');
    this.db.exec("UPDATE accounts SET config_id = account_id WHERE config_id IS NULL");

    this.migrateGroups();
    this.migrateUsers();
    this.migrateMessages();
    this.migrateAssets();
    this.migrateState();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS user_profiles (
        uid TEXT PRIMARY KEY,
        screen_name TEXT,
        gender TEXT,
        birthday TEXT,
        location TEXT,
        education TEXT,
        work_experience TEXT,
        sunshine_credit INTEGER,
        registered_at TEXT,
        statuses_count INTEGER,
        friends_count INTEGER,
        followers_count INTEGER,
        description TEXT,
        profile_url TEXT,
        avatar_url TEXT,
        avatar_hd_url TEXT,
        weibo_level INTEGER,
        member_level INTEGER,
        verified INTEGER NOT NULL DEFAULT 0,
        verified_type INTEGER,
        verified_reason TEXT,
        raw_json TEXT,
        scraped_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS group_members (
        account_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        uid TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, group_id, uid)
      );
      CREATE INDEX IF NOT EXISTS idx_group_members_uid ON group_members (uid);
      CREATE INDEX IF NOT EXISTS idx_user_profiles_screen_name ON user_profiles (screen_name);
      CREATE TABLE IF NOT EXISTS proxy_cache (
        cache_key TEXT PRIMARY KEY,
        content_type TEXT NOT NULL,
        data BLOB NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_proxy_cache_expires ON proxy_cache (expires_at);
      CREATE INDEX IF NOT EXISTS idx_messages_account_group_time ON messages (account_id, group_id, message_time);
      CREATE INDEX IF NOT EXISTS idx_messages_search ON messages (content, sender_name, sender_uid);
      CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages (account_id, sender_uid);
    `);
  }

  private tableExists(table: string): boolean {
    return Boolean(this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  }

  private columns(table: string): Set<string> {
    if (!this.tableExists(table)) return new Set();
    return new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name));
  }

  private ensureColumn(table: string, column: string, type: string): void {
    if (!this.columns(table).has(column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  private migrateGroups(): void {
    const columns = this.columns('groups');
    if (!columns.size) {
      this.createGroups();
      return;
    }
    if (columns.has('account_id')) return;

    this.db.exec('ALTER TABLE groups RENAME TO groups_legacy');
    this.createGroups();
    this.db.exec(`
      INSERT INTO groups (account_id, group_id, name, tracked, raw_json, updated_at)
      SELECT 'default', group_id, name, 1, raw_json, updated_at FROM groups_legacy
    `);
    this.db.exec('DROP TABLE groups_legacy');
  }

  private createGroups(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS groups (
        account_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        name TEXT NOT NULL,
        tracked INTEGER NOT NULL DEFAULT 1,
        raw_json TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, group_id)
      );
    `);
  }

  private migrateUsers(): void {
    const columns = this.columns('users');
    if (!columns.size) {
      this.createUsers();
      return;
    }
    if (columns.has('account_id')) return;

    this.db.exec('ALTER TABLE users RENAME TO users_legacy');
    this.createUsers();
    this.db.exec(`
      INSERT INTO users (account_id, uid, screen_name, profile_url, avatar_url, raw_json, updated_at)
      SELECT 'default', uid, screen_name, profile_url, avatar_url, raw_json, updated_at FROM users_legacy
    `);
    this.db.exec('DROP TABLE users_legacy');
  }

  private createUsers(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        account_id TEXT NOT NULL,
        uid TEXT NOT NULL,
        screen_name TEXT,
        profile_url TEXT,
        avatar_url TEXT,
        raw_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, uid)
      );
    `);
  }

  private migrateMessages(): void {
    const columns = this.columns('messages');
    if (!columns.size) {
      this.createMessages();
      return;
    }
    if (columns.has('account_id')) {
      this.ensureMessageClassificationColumns();
      return;
    }

    this.db.exec('ALTER TABLE messages RENAME TO messages_legacy');
    this.createMessages();
    this.db.exec(`
      INSERT INTO messages (
        account_id, group_id, message_id, message_time, sender_uid, sender_name, content,
        message_type, sub_type, media_type, recall_status, raw_json, inserted_at, updated_at
      )
      SELECT 'default', group_id, message_id, message_time, sender_uid, sender_name, content,
        message_type, sub_type, media_type, recall_status, raw_json, inserted_at, updated_at
      FROM messages_legacy
    `);
    this.db.exec('DROP TABLE messages_legacy');
    this.backfillMessageKinds();
  }

  private createMessages(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        account_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        message_time INTEGER,
        sender_uid TEXT,
        sender_name TEXT,
        content TEXT,
        message_type INTEGER,
        sub_type INTEGER,
        media_type INTEGER,
        recall_status INTEGER,
        is_system INTEGER NOT NULL DEFAULT 0,
        message_kind TEXT NOT NULL DEFAULT 'user_message',
        raw_json TEXT NOT NULL,
        inserted_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, group_id, message_id)
      );
    `);
  }

  private migrateAssets(): void {
    const columns = this.columns('message_assets');
    if (!columns.size) {
      this.createAssets();
      return;
    }
    if (columns.has('account_id')) return;

    this.db.exec('ALTER TABLE message_assets RENAME TO message_assets_legacy');
    this.createAssets();
    this.db.exec(`
      INSERT INTO message_assets (account_id, group_id, message_id, asset_type, asset_key, url, title, raw_json, updated_at)
      SELECT 'default', group_id, message_id, asset_type, asset_key, url, title, raw_json, updated_at
      FROM message_assets_legacy
    `);
    this.db.exec('DROP TABLE message_assets_legacy');
  }

  private createAssets(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS message_assets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        asset_type TEXT NOT NULL,
        asset_key TEXT NOT NULL,
        url TEXT,
        title TEXT,
        raw_json TEXT,
        updated_at INTEGER NOT NULL,
        UNIQUE(account_id, group_id, message_id, asset_type, asset_key)
      );
    `);
  }

  private migrateState(): void {
    const columns = this.columns('crawl_state');
    if (!columns.size) {
      this.createState();
      return;
    }
    if (columns.has('account_id')) return;

    this.db.exec('ALTER TABLE crawl_state RENAME TO crawl_state_legacy');
    this.createState();
    this.db.exec(`
      INSERT INTO crawl_state (account_id, group_id, newest_mid, oldest_mid, last_history_at, last_poll_at, updated_at)
      SELECT 'default', group_id, newest_mid, oldest_mid, last_history_at, last_poll_at, updated_at
      FROM crawl_state_legacy
    `);
    this.db.exec('DROP TABLE crawl_state_legacy');
  }

  private createState(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS crawl_state (
        account_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        newest_mid TEXT,
        oldest_mid TEXT,
        last_history_at INTEGER,
        last_poll_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, group_id)
      );
    `);
    this.ensureMessageClassificationColumns();
  }

  private ensureMessageClassificationColumns(): void {
    this.ensureColumn('messages', 'is_system', "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn('messages', 'message_kind', "TEXT NOT NULL DEFAULT 'user_message'");
    this.backfillMessageKinds();
  }

  private backfillMessageKinds(): void {
    const rows = this.db.prepare(`
      SELECT account_id, group_id, message_id, sender_uid, sender_name, sub_type, content, raw_json
      FROM messages
      WHERE message_kind = 'user_message' OR message_kind IS NULL
    `).all() as Array<Record<string, unknown>>;

    const update = this.db.prepare(`
      UPDATE messages
      SET is_system = ?, message_kind = ?
      WHERE account_id = ? AND group_id = ? AND message_id = ?
    `);

    for (const row of rows) {
      const classification = classifyMessage({
        senderUid: row.sender_uid,
        senderName: row.sender_name,
        subType: row.sub_type,
        content: row.content,
        rawJson: row.raw_json,
      });
      if (classification.messageKind === 'user_message') continue;
      update.run(1, classification.messageKind, String(row.account_id), String(row.group_id), String(row.message_id));
    }
  }
}
