import type { Page } from 'playwright';
import type { ChatDatabase } from './db.js';
import { queryGroupMembers, queryUserShow, queryUserCareer } from './weibo-api.js';

// Re-scrape profiles older than 7 days
const STALE_PROFILE_MS = 7 * 24 * 60 * 60 * 1000;
// Delay between per-user API calls to avoid rate-limiting
const SCRAPE_DELAY_MS = 350;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asStr(v: unknown): string | undefined {
  return v == null || v === '' ? undefined : String(v);
}

function asInt(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface SyncMembersResult {
  apiMemberCount: number;
  dbMemberCount: number;
  newUids: number;
  uidsNeedingScrape: string[];
}

export async function syncGroupMemberList(
  db: ChatDatabase,
  page: Page,
  accountId: string,
  groupId: string,
): Promise<SyncMembersResult> {
  const result = await queryGroupMembers(page, groupId);

  const seeded = new Set<string>();
  for (const member of result.members) {
    if (!member.uid) continue;
    await db.upsertGroupMember(accountId, groupId, member.uid);
    // Seed basic profile data from member_infos (partial; the full scrape below fills the rest)
    await db.upsertUserProfile({
      uid: member.uid,
      screenName: member.screenName,
      weiboLevel: member.level,
      verified: member.verified ? 1 : 0,
      avatarUrl: member.profileImageUrl,
    });
    seeded.add(member.uid);
  }
  // Enroll roster uids that carried no member_info so they still get a full profile scrape.
  for (const uid of result.allUids) {
    if (uid && !seeded.has(uid)) await db.upsertGroupMember(accountId, groupId, uid);
  }

  const dbMemberCount = await db.getGroupMemberCount(accountId, groupId);
  const uidsNeedingScrape = await db.listUidsNeedingProfileScrape(
    accountId,
    groupId,
    Date.now() - STALE_PROFILE_MS,
  );

  return {
    apiMemberCount: result.memberCount,
    dbMemberCount,
    newUids: Math.max(result.members.length, result.allUids.length),
    uidsNeedingScrape,
  };
}

export interface ScrapeProfilesResult {
  total: number;
  updated: number;
  failed: number;
}

export async function scrapeUserProfiles(
  db: ChatDatabase,
  page: Page,
  uids: string[],
  onProgress?: (done: number, total: number) => void,
): Promise<ScrapeProfilesResult> {
  let updated = 0;
  let failed = 0;

  for (let i = 0; i < uids.length; i++) {
    const uid = uids[i];
    try {
      const [showResult, careerResult] = await Promise.allSettled([
        queryUserShow(page, uid),
        queryUserCareer(page, uid),
      ]);

      const user = showResult.status === 'fulfilled' && isRecord(showResult.value)
        ? showResult.value : {};
      const careerData = careerResult.status === 'fulfilled' && isRecord(careerResult.value)
        ? (isRecord((careerResult.value as Record<string, unknown>).career)
            ? (careerResult.value as Record<string, unknown>).career as Record<string, unknown>
            : {})
        : {};

      const education = Array.isArray(careerData.school) && careerData.school.length > 0
        ? JSON.stringify(careerData.school)
        : undefined;
      const workExperience = Array.isArray(careerData.company) && careerData.company.length > 0
        ? JSON.stringify(careerData.company)
        : undefined;

      await db.upsertUserProfile({
        uid,
        screenName:    asStr(user.screen_name),
        gender:        asStr(user.gender),
        birthday:      asStr(user.birthday),
        location:      asStr(user.location),
        education,
        workExperience,
        sunshineCredit: asInt(user.credit_score),
        registeredAt:  asStr(user.created_at),
        statusesCount: asInt(user.statuses_count),
        friendsCount:  asInt(user.friends_count),
        followersCount: asInt(user.followers_count),
        description:   asStr(user.description),
        profileUrl:    asStr(user.profile_url),
        avatarUrl:     asStr(user.avatar_large),
        avatarHdUrl:   asStr(user.avatar_hd),
        weiboLevel:    asInt(user.urank),
        memberLevel:   asInt(user.mbrank),
        verified:      user.verified ? 1 : 0,
        verifiedType:  asInt(user.verified_type),
        verifiedReason: asStr(user.verified_reason),
        rawJson:       { user, career: careerData },
      });
      updated++;
    } catch (err) {
      console.warn(`[profile-scraper] uid=${uid} failed:`, err instanceof Error ? err.message : String(err));
      failed++;
    }

    onProgress?.(i + 1, uids.length);
    if (i < uids.length - 1) await sleep(SCRAPE_DELAY_MS);
  }

  return { total: uids.length, updated, failed };
}

export async function runGroupProfileSync(
  db: ChatDatabase,
  page: Page,
  accountId: string,
  group: { id: string; name: string },
): Promise<void> {
  let syncResult: SyncMembersResult;
  try {
    syncResult = await syncGroupMemberList(db, page, accountId, group.id);
  } catch (err) {
    console.warn(`[profile-scraper] [${accountId}/${group.name}] member list sync failed:`, err instanceof Error ? err.message : String(err));
    return;
  }

  const { apiMemberCount, dbMemberCount, uidsNeedingScrape } = syncResult;

  if (apiMemberCount > dbMemberCount) {
    console.log(`[profile-scraper] [${accountId}/${group.name}] member count grew: db=${dbMemberCount} api=${apiMemberCount}`);
  }

  if (uidsNeedingScrape.length === 0) return;

  console.log(`[profile-scraper] [${accountId}/${group.name}] scraping ${uidsNeedingScrape.length} profile(s)`);

  const result = await scrapeUserProfiles(db, page, uidsNeedingScrape, (done, total) => {
    if (done % 20 === 0 || done === total) {
      console.log(`[profile-scraper] [${accountId}/${group.name}] ${done}/${total}`);
    }
  });

  console.log(`[profile-scraper] [${accountId}/${group.name}] done — updated=${result.updated} failed=${result.failed}`);
}
