import { and, desc, eq, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { accounts, groupMembers, userProfiles } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';
import { USER_PROFILE_FIELDS, type StoredUserProfile } from '../types.js';

export class UsersRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  private profileSearch(query?: string): SQL | undefined {
    if (query === undefined) return undefined;
    const pattern: string = `%${query.trim().replace(/[%_\\]/g, '\\$&')}%`;
    return or(
      sql`${userProfiles.uid} ILIKE ${pattern} ESCAPE '\\'`,
      sql`${userProfiles.screenName} ILIKE ${pattern} ESCAPE '\\'`,
    );
  }

  private membershipScope(accountId?: string, groupId?: string, ownerUserId?: string) {
    if (!accountId && !ownerUserId) return undefined;
    return this.db
      .select({
        uid: groupMembers.uid,
        lastSeenAt: sql<number>`max(${groupMembers.lastSeenAt})`.as('last_seen_at'),
      })
      .from(groupMembers)
      .innerJoin(accounts, eq(accounts.accountId, groupMembers.accountId))
      .where(
        and(
          accountId ? eq(groupMembers.accountId, accountId) : undefined,
          groupId ? eq(groupMembers.groupId, groupId) : undefined,
          ownerUserId ? eq(accounts.ownerUserId, ownerUserId) : undefined,
        ),
      )
      .groupBy(groupMembers.uid)
      .as('member_scope');
  }

  async upsertUserProfile(profile: StoredUserProfile): Promise<void> {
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
        verified: profile.verified ?? 0,
        verifiedType: profile.verifiedType ?? null,
        verifiedReason: profile.verifiedReason ?? null,
        rawJson: profile.rawJson ?? null,
        scrapedAt: nowEpochSql,
        updatedAt: nowEpochSql,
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

  async getUserProfile(uid: string, ownerUserId?: string): Promise<Record<string, unknown> | undefined> {
    const scope: ReturnType<typeof this.membershipScope> = this.membershipScope(
      undefined,
      undefined,
      ownerUserId,
    );
    const rows: Pick<typeof userProfiles.$inferSelect, keyof typeof USER_PROFILE_FIELDS | 'updatedAt'>[] =
      await this.db
        .select({ ...USER_PROFILE_FIELDS, updatedAt: userProfiles.updatedAt })
        .from(userProfiles)
        .where(
          and(
            eq(userProfiles.uid, uid),
            scope ? inArray(userProfiles.uid, this.db.select({ uid: scope.uid }).from(scope)) : undefined,
          ),
        )
        .limit(1);
    return rows[0];
  }

  /** Read a bounded set of profiles in the caller's UID order. */
  async getUserProfilesByUids(uids: string[], ownerUserId?: string): Promise<Array<Record<string, unknown>>> {
    if (uids.length === 0) return [];
    const scope: ReturnType<typeof this.membershipScope> = this.membershipScope(
      undefined,
      undefined,
      ownerUserId,
    );
    const rows: Pick<typeof userProfiles.$inferSelect, keyof typeof USER_PROFILE_FIELDS | 'updatedAt'>[] =
      await this.db
        .select({ ...USER_PROFILE_FIELDS, updatedAt: userProfiles.updatedAt })
        .from(userProfiles)
        .where(
          and(
            inArray(userProfiles.uid, uids),
            scope ? inArray(userProfiles.uid, this.db.select({ uid: scope.uid }).from(scope)) : undefined,
          ),
        );
    const byUid: Map<string, (typeof rows)[number]> = new Map(rows.map((row) => [row.uid, row]));
    return uids.flatMap((uid) => {
      const row: ReturnType<typeof byUid.get> = byUid.get(uid);
      return row ? [row] : [];
    });
  }

  async getAvatarUrlsByUids(uids: string[]): Promise<Array<{ uid: string; avatarUrl: string | null }>> {
    if (uids.length === 0) return [];
    return this.db
      .select({ uid: userProfiles.uid, avatarUrl: userProfiles.avatarUrl })
      .from(userProfiles)
      .where(inArray(userProfiles.uid, uids))
      .execute();
  }

  async countUserProfiles(
    options: { groupId?: string; accountId?: string; ownerUserId?: string; q?: string } = {},
  ): Promise<number> {
    const { groupId, accountId, ownerUserId }: typeof options = options;
    const scope: ReturnType<typeof this.membershipScope> = this.membershipScope(
      accountId,
      groupId,
      ownerUserId,
    );
    if (scope) {
      const rows: { cnt: number }[] = await this.db
        .select({ cnt: sql<number>`count(*)` })
        .from(scope)
        .innerJoin(userProfiles, eq(userProfiles.uid, scope.uid))
        .where(this.profileSearch(options.q))
        .limit(1);
      return Number(rows[0]?.cnt ?? 0);
    }
    const rows: { cnt: number }[] = await this.db
      .select({ cnt: sql<number>`count(*)` })
      .from(userProfiles)
      .where(this.profileSearch(options.q))
      .limit(1);
    return Number(rows[0]?.cnt ?? 0);
  }

  async listUserProfiles(
    options: {
      groupId?: string;
      accountId?: string;
      ownerUserId?: string;
      limit?: number;
      offset?: number;
      q?: string;
    } = {},
  ): Promise<Array<Record<string, unknown>>> {
    const { groupId, accountId, ownerUserId, limit = 200, offset = 0 }: typeof options = options;
    const scope: ReturnType<typeof this.membershipScope> = this.membershipScope(
      accountId,
      groupId,
      ownerUserId,
    );
    if (scope) {
      return this.db
        .select(USER_PROFILE_FIELDS)
        .from(scope)
        .innerJoin(userProfiles, eq(userProfiles.uid, scope.uid))
        .where(this.profileSearch(options.q))
        .orderBy(desc(scope.lastSeenAt), desc(userProfiles.updatedAt), desc(userProfiles.uid))
        .limit(limit)
        .offset(offset)
        .execute();
    }
    return this.db
      .select(USER_PROFILE_FIELDS)
      .from(userProfiles)
      .where(this.profileSearch(options.q))
      .orderBy(desc(userProfiles.updatedAt), desc(userProfiles.uid))
      .limit(limit)
      .offset(offset)
      .execute();
  }

  async upsertGroupMember(accountId: string, groupId: string, uid: string): Promise<void> {
    await this.upsertGroupMembers(accountId, groupId, [uid]);
  }

  async upsertGroupMembers(accountId: string, groupId: string, uids: string[]): Promise<void> {
    const uniqueUids: string[] = [...new Set(uids)].filter(Boolean);
    if (uniqueUids.length === 0) return;
    const now: number = Math.floor(Date.now() / 1000);
    await this.db
      .insert(groupMembers)
      .values(uniqueUids.map((uid) => ({ accountId, groupId, uid, firstSeenAt: now, lastSeenAt: now })))
      .onConflictDoUpdate({
        target: [groupMembers.accountId, groupMembers.groupId, groupMembers.uid],
        set: { lastSeenAt: sql`excluded.last_seen_at` },
      })
      .execute();
  }

  /** Seed roster fields without refreshing the age of an existing full scrape. */
  async seedUserProfiles(
    profiles: Array<Pick<StoredUserProfile, 'uid' | 'screenName' | 'weiboLevel' | 'verified' | 'avatarUrl'>>,
  ): Promise<void> {
    if (profiles.length === 0) return;
    await this.db
      .insert(userProfiles)
      .values(
        profiles.map((profile) => ({
          uid: profile.uid,
          screenName: profile.screenName ?? null,
          weiboLevel: profile.weiboLevel ?? null,
          verified: profile.verified ?? 0,
          avatarUrl: profile.avatarUrl ?? null,
          scrapedAt: nowEpochSql,
          updatedAt: nowEpochSql,
        })),
      )
      .onConflictDoUpdate({
        target: userProfiles.uid,
        set: {
          screenName: sql`coalesce(excluded.screen_name, user_profiles.screen_name)`,
          weiboLevel: sql`coalesce(excluded.weibo_level, user_profiles.weibo_level)`,
          verified: sql`excluded.verified`,
          avatarUrl: sql`coalesce(excluded.avatar_url, user_profiles.avatar_url)`,
          updatedAt: nowEpochSql,
        },
      })
      .execute();
  }

  async getGroupMemberCount(accountId: string, groupId: string): Promise<number> {
    const rows: { cnt: number }[] = await this.db
      .select({ cnt: sql<number>`count(*)` })
      .from(groupMembers)
      .where(and(eq(groupMembers.accountId, accountId), eq(groupMembers.groupId, groupId)))
      .limit(1);
    return Number(rows[0]?.cnt ?? 0);
  }

  async listGroupMemberUids(accountId: string, groupId: string): Promise<string[]> {
    const rows: { uid: string }[] = await this.db
      .select({ uid: groupMembers.uid })
      .from(groupMembers)
      .where(and(eq(groupMembers.accountId, accountId), eq(groupMembers.groupId, groupId)))
      .orderBy(desc(groupMembers.lastSeenAt))
      .execute();
    return rows.map((r) => r.uid);
  }

  async listGroupMemberAvatarUrls(accountId: string, groupId: string): Promise<string[]> {
    const rows: { avatarUrl: string | null }[] = await this.db
      .select({ avatarUrl: userProfiles.avatarUrl })
      .from(groupMembers)
      .innerJoin(userProfiles, eq(userProfiles.uid, groupMembers.uid))
      .where(and(eq(groupMembers.accountId, accountId), eq(groupMembers.groupId, groupId)))
      .execute();
    return rows.flatMap((row) => (row.avatarUrl ? [row.avatarUrl] : []));
  }

  async listAccountGroupMemberAvatarUrls(accountId: string): Promise<string[]> {
    const rows: { avatarUrl: string | null }[] = await this.db
      .selectDistinct({ avatarUrl: userProfiles.avatarUrl })
      .from(groupMembers)
      .innerJoin(userProfiles, eq(userProfiles.uid, groupMembers.uid))
      .where(eq(groupMembers.accountId, accountId))
      .execute();
    return rows.flatMap((row) => (row.avatarUrl ? [row.avatarUrl] : []));
  }

  async listUidsNeedingProfileScrape(
    accountId: string,
    groupId: string,
    staleBefore: number,
  ): Promise<string[]> {
    const staleTs: number = Math.floor(staleBefore / 1000);
    const rows: { uid: string }[] = await this.db
      .select({ uid: groupMembers.uid })
      .from(groupMembers)
      .leftJoin(userProfiles, eq(userProfiles.uid, groupMembers.uid))
      .where(
        and(
          eq(groupMembers.accountId, accountId),
          eq(groupMembers.groupId, groupId),
          or(
            isNull(userProfiles.uid),
            isNull(userProfiles.rawJson),
            sql`(${userProfiles.rawJson} -> 'user') = '{}'::jsonb`,
            lt(userProfiles.scrapedAt, staleTs),
          ),
        ),
      )
      .orderBy(desc(groupMembers.lastSeenAt))
      .execute();
    return rows.map((r) => r.uid);
  }
}
