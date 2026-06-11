/**
 * User profile scraper — syncs group member lists and scrapes Weibo user profiles.
 *
 * Profile data is fetched from weibo.com's internal AJAX endpoints
 * (/ajax/profile/info + /ajax/profile/detail) which require a page on the
 * weibo.com domain.  The old IM‑web API endpoints (users/show.json,
 * profile/career.json) returned 403 / 502 for most users and are no longer used.
 */
import type { Page } from 'playwright';
import type { ChatDatabase } from '../db/index.js';
import { rootLogger, type Logger } from '../logger.js';
import { queryGroupMembers } from '../weibo/api.js';
import { asInt, asStr } from '../utils/helpers.js';

const log: Logger = rootLogger.child({ module: 'profile-scraper' });

// Re-scrape profiles older than 7 days
const STALE_PROFILE_MS = 7 * 24 * 60 * 60 * 1000;
// Delay between per-user AJAX calls to avoid rate-limiting
const SCRAPE_DELAY_MS = 350;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Weibo.com AJAX profile fetchers ────────────────────────────────────────────

interface WeiboAjaxUser {
  id?: number;
  screen_name?: string;
  gender?: string;
  location?: string;
  description?: string;
  profile_url?: string;
  avatar_large?: string;
  avatar_hd?: string;
  profile_image_url?: string;
  followers_count?: number;
  friends_count?: number;
  statuses_count?: number;
  verified?: boolean;
  verified_type?: number;
  verified_reason?: string;
  urank?: number;
  mbrank?: number;
}

interface WeiboAjaxCareer {
  birthday?: string;
  created_at?: string;
  description?: string;
  gender?: string;
  company?: string;
  ip_location?: string;
  hometown?: string;
  career?: { company?: string };
  education?: { school?: string };
  sunshine_credit?: { level?: string };
}

/**
 * Call weibo.com internal AJAX endpoints from the given page (must be on the
 * weibo.com domain).  Returns {user, career} — each may be empty on failure.
 */
async function fetchProfileFromWeibo(
  weiboPage: Page,
  uid: string,
): Promise<{ user: WeiboAjaxUser; career: WeiboAjaxCareer }> {
  return weiboPage.evaluate(async (u) => {
    const headers = { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' };

    const [infoRes, detailRes] = await Promise.allSettled([
      fetch(`/ajax/profile/info?uid=${u}`, { headers }),
      fetch(`/ajax/profile/detail?uid=${u}`, { headers }),
    ]);

    let user: Record<string, unknown> = {};
    let career: Record<string, unknown> = {};

    if (infoRes.status === 'fulfilled' && infoRes.value.ok) {
      try {
        const json = await infoRes.value.json() as Record<string, unknown>;
        if (json.ok && json.data && typeof json.data === 'object') {
          user = (json.data as Record<string, unknown>).user as Record<string, unknown> || {};
        }
      } catch { /* malformed response */ }
    }

    if (detailRes.status === 'fulfilled' && detailRes.value.ok) {
      try {
        const json = await detailRes.value.json() as Record<string, unknown>;
        if (json.ok && json.data && typeof json.data === 'object') {
          career = json.data as Record<string, unknown>;
        }
      } catch { /* malformed response */ }
    }

    return { user, career };
  }, uid) as Promise<{ user: WeiboAjaxUser; career: WeiboAjaxCareer }>;
}

/** Map weibo.com AJAX responses → StoredUserProfile fields. */
function mapProfile(uid: string, user: WeiboAjaxUser, career: WeiboAjaxCareer): Record<string, unknown> {
  // Require at least screen_name or avatar — otherwise the user is banned/deleted
  // and the API returned no meaningful profile data.
  const screenName = asStr(user.screen_name);
  const avatarUrl = asStr(user.avatar_large ?? user.avatar_hd ?? user.profile_image_url);

  if (!screenName && !avatarUrl) return {};

  // sunshine_credit.level is a label like "阳光信用极好", not a number.
  const sunshineLabel = career.sunshine_credit?.level;

  return {
    uid,
    screenName,
    gender: asStr(user.gender ?? career.gender),
    location: asStr(user.location),
    description: asStr(career.description ?? user.description),
    birthday: asStr(career.birthday),
    education: asStr(career.education?.school),
    workExperience: asStr(career.career?.company ?? career.company),
    sunshineCredit: sunshineLabel ? (sunshineLabel.includes('极好') ? 5 : sunshineLabel.includes('较好') ? 4 : sunshineLabel.includes('一般') ? 3 : 2) : undefined,
    registeredAt: asStr(career.created_at),
    statusesCount: asInt(user.statuses_count),
    friendsCount: asInt(user.friends_count),
    followersCount: asInt(user.followers_count),
    profileUrl: asStr(user.profile_url),
    avatarUrl,
    avatarHdUrl: asStr(user.avatar_hd),
    weiboLevel: asInt(user.urank),
    memberLevel: asInt(user.mbrank),
    verified: user.verified ? 1 : 0,
    verifiedType: asInt(user.verified_type),
    verifiedReason: asStr(user.verified_reason),
  };
}

// ── Public API ─────────────────────────────────────────────────────────────────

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
    // Seed basic profile data from member_infos (partial; the full scrape below fills the rest).
    // Do NOT set rawJson here — only the full profile scrape sets it, so listUidsNeedingProfileScrape
    // can distinguish seed-only profiles from fully scraped ones.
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
  skipped: number; // banned / deleted accounts — marked so they aren't retried
}

/**
 * Scrape Weibo user profiles using the weibo.com AJAX endpoints.
 *
 * `weiboPage` **must** be a Page on the `weibo.com` domain (any page works —
 * the home page is fine).  The internal AJAX endpoints are only accessible from
 * that domain.
 */
export async function scrapeUserProfiles(
  db: ChatDatabase,
  weiboPage: Page,
  uids: string[],
  onProgress?: (done: number, total: number) => void,
): Promise<ScrapeProfilesResult> {
  let updated = 0;
  let failed = 0;
  let skipped = 0;

  for (let i = 0; i < uids.length; i++) {
    const uid = uids[i];
    try {
      const { user, career } = await fetchProfileFromWeibo(weiboPage, uid);
      const profile = mapProfile(uid, user, career);

      if (Object.keys(profile).length <= 1) {
        // No meaningful profile data — the account is likely banned or deleted.
        // Write a sentinel so listUidsNeedingProfileScrape doesn't keep retrying.
        await db.upsertUserProfile({
          uid,
          verified: 0,
          rawJson: { _weibo_error: 'banned_or_deleted' },
        });
        skipped++;
      } else {
        await db.upsertUserProfile({
          ...profile,
          rawJson: { user, career },
        } as Parameters<ChatDatabase['upsertUserProfile']>[0]);
        updated++;
      }
    } catch (err) {
      log.warn({ uid, err: err instanceof Error ? err.message : String(err) }, 'profile scrape failed');
      failed++;
    }

    onProgress?.(i + 1, uids.length);
    if (i < uids.length - 1) await sleep(SCRAPE_DELAY_MS);
  }

  return { total: uids.length, updated, failed, skipped };
}

export async function runGroupProfileSync(
  db: ChatDatabase,
  page: Page,
  accountId: string,
  group: { id: string; name: string },
): Promise<void> {
  // 1. Sync member list via IM chat page
  let syncResult: SyncMembersResult;
  try {
    syncResult = await syncGroupMemberList(db, page, accountId, group.id);
  } catch (err) {
    log.warn({ accountId, group: group.name, err: err instanceof Error ? err.message : String(err) }, 'member list sync failed');
    return;
  }

  const { apiMemberCount, dbMemberCount, uidsNeedingScrape } = syncResult;

  if (apiMemberCount > dbMemberCount) {
    log.info({ accountId, group: group.name, dbMemberCount, apiMemberCount }, 'member count grew');
  }

  if (uidsNeedingScrape.length === 0) return;

  log.info({ accountId, group: group.name, count: uidsNeedingScrape.length }, 'scraping profiles');

  // 2. Open a weibo.com page in the same browser context for the AJAX calls
  const weiboPage = await page.context().newPage();
  try {
    await weiboPage.goto('https://weibo.com', { waitUntil: 'domcontentloaded' });
    await weiboPage.waitForTimeout(1000);

    const result = await scrapeUserProfiles(db, weiboPage, uidsNeedingScrape, (done, total) => {
      if (done % 20 === 0 || done === total) {
        log.info({ accountId, group: group.name, done, total }, 'profile scrape progress');
      }
    });

    log.info({ accountId, group: group.name, updated: result.updated, failed: result.failed, skipped: result.skipped }, 'profile sync done');
  } finally {
    await weiboPage.close().catch(() => undefined);
  }
}
