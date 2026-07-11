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
import { classifyWeiboFailure, queryGroupMembers, WeiboApiError } from '../weibo/api.js';
import { asInt, asStr, isRecord } from '../utils/helpers.js';
import { sleep } from '../utils/navigation.js';
import type { AccountSessionGovernor } from './collector/governor.js';

const log: Logger = rootLogger.child({ module: 'profile-scraper' });

// Re-scrape profiles older than 7 days
const STALE_PROFILE_MS = 7 * 24 * 60 * 60 * 1000;
// Delay between per-user AJAX calls to avoid rate-limiting
const SCRAPE_DELAY_MS = 350;

export function profileScrapeDelayMs(governor?: AccountSessionGovernor): number {
  return SCRAPE_DELAY_MS * (governor?.queuePacingMultiplier() ?? 1);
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

class ProfileNotFoundError extends Error {
  constructor(uid: string) {
    super(`profile ${uid} returned no meaningful profile data`);
    this.name = 'ProfileNotFoundError';
  }
}

/**
 * Call weibo.com internal AJAX endpoints from the given page (must be on the
 * weibo.com domain).  Returns {user, career} — each may be empty on failure.
 */
async function fetchProfileFromWeibo(
  weiboPage: Page,
  uid: string,
): Promise<{ user: WeiboAjaxUser; career: WeiboAjaxCareer }> {
  type Envelope =
    | { ok: true; user: WeiboAjaxUser; career: WeiboAjaxCareer }
    | { ok: false; status: number; body?: unknown; rawText?: string };

  const envelope = await weiboPage.evaluate(async (u) => {
    const headers = { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' };

    function isNotFoundBody(body: unknown): boolean {
      const text = JSON.stringify(body).toLowerCase();
      return /not.?found|deleted|banned|不存在|已注销|用户不存在|该用户/.test(text);
    }

    async function fetchJson(path: string) {
      const response = await fetch(path, { headers });
      const rawText = await response.text();
      let body: unknown;
      try {
        body = rawText ? JSON.parse(rawText) : {};
      } catch {
        return { ok: false as const, status: response.status, rawText };
      }
      if (!response.ok || !body || typeof body !== 'object') {
        return { ok: false as const, status: response.status, body, rawText };
      }
      return {
        ok: true as const,
        status: response.status,
        body: body as Record<string, unknown>,
        notFound: isNotFoundBody(body),
      };
    }

    const [infoResult, detailResult] = await Promise.all([
      fetchJson(`/ajax/profile/info?uid=${u}`),
      fetchJson(`/ajax/profile/detail?uid=${u}`),
    ]);
    if (!infoResult.ok) return infoResult;
    if (!detailResult.ok) return detailResult;
    const infoJson = infoResult.body;
    const detailJson = detailResult.body;

    if ((infoJson.ok === 0 || infoJson.ok === false) && infoResult.notFound) {
      return { ok: true as const, user: {}, career: { _notFound: true } };
    }
    if ((detailJson.ok === 0 || detailJson.ok === false) && detailResult.notFound) {
      return { ok: true as const, user: {}, career: { _notFound: true } };
    }
    if (infoJson.ok === 0 || infoJson.ok === false) {
      return { ok: false as const, status: infoResult.status, body: infoJson };
    }
    if (detailJson.ok === 0 || detailJson.ok === false) {
      return { ok: false as const, status: detailResult.status, body: detailJson };
    }

    const infoData = infoJson.data && typeof infoJson.data === 'object'
      ? infoJson.data as Record<string, unknown>
      : {};
    const user = infoData.user && typeof infoData.user === 'object'
      ? infoData.user as Record<string, unknown>
      : {};
    const career = detailJson.data && typeof detailJson.data === 'object'
      ? detailJson.data as Record<string, unknown>
      : {};
    return { ok: true as const, user, career };
  }, uid) as Envelope;

  if (!envelope.ok) {
    const code = classifyWeiboFailure(envelope);
    throw new WeiboApiError(`profile endpoint failed (${code})`, code);
  }
  return { user: envelope.user, career: envelope.career };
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
  governor?: AccountSessionGovernor,
): Promise<SyncMembersResult> {
  const result = governor
    ? await governor.execute('job', () => queryGroupMembers(page, groupId), { malformedIsTransient: true })
    : await queryGroupMembers(page, groupId);

  const seeded = new Set<string>();
  for (const member of result.members) {
    if (!member.uid) continue;
    await db.users.upsertGroupMember(accountId, groupId, member.uid);
    // Seed basic profile data from member_infos (partial; the full scrape below fills the rest).
    // Do NOT set rawJson here — only the full profile scrape sets it, so listUidsNeedingProfileScrape
    // can distinguish seed-only profiles from fully scraped ones.
    await db.users.upsertUserProfile({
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
    if (uid && !seeded.has(uid)) await db.users.upsertGroupMember(accountId, groupId, uid);
  }

  const dbMemberCount = await db.users.getGroupMemberCount(accountId, groupId);
  const uidsNeedingScrape = await db.users.listUidsNeedingProfileScrape(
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
  governor?: AccountSessionGovernor,
): Promise<ScrapeProfilesResult> {
  let updated = 0;
  let failed = 0;
  let skipped = 0;

  for (let i = 0; i < uids.length; i++) {
    const uid = uids[i];
    try {
      const { user, career } = governor
        ? await governor.execute('job', () => fetchProfileFromWeibo(weiboPage, uid), { malformedIsTransient: true })
        : await fetchProfileFromWeibo(weiboPage, uid);
      const profile = mapProfile(uid, user, career);

      if (Object.keys(profile).length <= 1) {
        if (!isRecord(career) || career._notFound !== true) {
          throw new ProfileNotFoundError(uid);
        }
        // No meaningful profile data — the account is likely banned or deleted.
        // Write a sentinel so listUidsNeedingProfileScrape doesn't keep retrying.
        await db.users.upsertUserProfile({
          uid,
          verified: 0,
          rawJson: { _weibo_error: 'banned_or_deleted' },
        });
        skipped++;
      } else {
        await db.users.upsertUserProfile({
          ...profile,
          rawJson: { user, career },
        } as Parameters<ChatDatabase['users']['upsertUserProfile']>[0]);
        updated++;
      }
    } catch (err) {
      if (governor && err instanceof WeiboApiError) throw err;
      log.warn({ uid, err: err instanceof Error ? err.message : String(err) }, 'profile scrape failed');
      failed++;
    }

    onProgress?.(i + 1, uids.length);
    if (i < uids.length - 1) await sleep(profileScrapeDelayMs(governor));
  }

  return { total: uids.length, updated, failed, skipped };
}

export async function runGroupProfileSync(
  db: ChatDatabase,
  page: Page,
  accountId: string,
  group: { id: string; name: string },
  governor?: AccountSessionGovernor,
): Promise<void> {
  // 1. Sync member list via IM chat page
  let syncResult: SyncMembersResult;
  try {
    syncResult = await syncGroupMemberList(db, page, accountId, group.id, governor);
  } catch (err) {
    if (governor && err instanceof WeiboApiError) throw err;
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

    const result = await scrapeUserProfiles(
      db,
      weiboPage,
      uidsNeedingScrape,
      (done, total) => {
        if (done % 20 === 0 || done === total) {
          log.info({ accountId, group: group.name, done, total }, 'profile scrape progress');
        }
      },
      governor,
    );

    log.info({ accountId, group: group.name, updated: result.updated, failed: result.failed, skipped: result.skipped }, 'profile sync done');
  } finally {
    await weiboPage.close().catch(() => undefined);
  }
}
