/**
 * User profile scraper — syncs group member lists and scrapes Weibo user profiles.
 *
 * Profile data is fetched from weibo.com's internal AJAX endpoints
 * (/ajax/profile/info + /ajax/profile/detail) which require a page on the
 * weibo.com domain.  The old IM‑web API endpoints (users/show.json,
 * profile/career.json) returned 403 / 502 for most users and are no longer used.
 */
import type { Page } from 'playwright';
import type { WeiboReader } from '../weibo/api.js';
import { performance } from 'node:perf_hooks';
import type { ChatDatabase } from '../db/index.js';
import { rootLogger, type Logger } from '../logger.js';
import {
  classifyWeiboFailure,
  queryGroupMembers,
  WeiboApiError,
  type GroupMembersResult,
} from '../weibo/api.js';
import { asInt, asStr, isRecord } from '../utils/helpers.js';
import { sleep } from '../utils/navigation.js';
import { avatarCacheIdentity, scheduleAvatarPrefetch } from './avatar-prefetch.js';
import type { AccountSessionGovernor } from './collector/governor.js';
import type {
  ProfileSyncBatchControls,
  ProfileSyncBatchOutcome,
  ProfileSyncProgress,
} from './collector/history.js';

const log: Logger = rootLogger.child({ module: 'profile-scraper' });

// Re-scrape profiles older than 7 days
const STALE_PROFILE_MS: number = 7 * 24 * 60 * 60 * 1000;
// Delay between per-user AJAX calls to avoid rate-limiting
const SCRAPE_DELAY_MS = 350 satisfies number;
const MEMBER_WRITE_BATCH_SIZE = 100 satisfies number;
// Profiles scraped per resumable quantum — small enough to finish well under the
// history-job lease TTL so a batch can never overrun its lease (defect 4).
const PROFILE_SCRAPE_BATCH: number = Math.max(1, Number(process.env.PROFILE_SYNC_BATCH_SIZE || 8));
// Hard deadline for one browser-side profile fetch pair; also passed to the
// in-page AbortSignal so a hung request cannot wedge the whole account (defect 4).
const PROFILE_FETCH_TIMEOUT_MS: number = Math.max(
  1000,
  Number(process.env.PROFILE_FETCH_TIMEOUT_MS || 15_000),
);
// Node-side deadline for a whole member-list sync / scrape batch.
const MEMBER_SYNC_DEADLINE_MS: number = Math.max(
  5000,
  Number(process.env.PROFILE_MEMBER_SYNC_DEADLINE_MS || 60_000),
);
const SCRAPE_BATCH_DEADLINE_MS: number = Math.max(
  5000,
  Number(process.env.PROFILE_SCRAPE_BATCH_DEADLINE_MS || 90_000),
);
const PROFILE_NAVIGATION_TIMEOUT_MS: number = Math.max(
  1000,
  Number(process.env.PROFILE_NAVIGATION_TIMEOUT_MS || 20_000),
);
class DeadlineExceededError extends Error {
  constructor(label: string, ms: number) {
    super(`${label} exceeded ${ms}ms deadline`);
    this.name = 'DeadlineExceededError';
  }
}

/** Race a promise against a hard deadline so a hung browser op can't wedge the loop. */
async function withDeadline<T>(
  op: Promise<T>,
  ms: number,
  label: string,
  onTimeout?: () => void | Promise<void>,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        void Promise.resolve(onTimeout?.()).catch(() => undefined);
      } catch {
        // The deadline still wins even if the best-effort abort hook throws.
      }
      reject(new DeadlineExceededError(label, ms));
    }, ms);
  });
  try {
    return await Promise.race([op, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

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
  weiboPage: WeiboReader,
  uid: string,
  timeoutMs = PROFILE_FETCH_TIMEOUT_MS,
): Promise<{ user: WeiboAjaxUser; career: WeiboAjaxCareer }> {
  if ('get' in weiboPage) {
    const query = '?uid=' + encodeURIComponent(uid);
    const [info, detail] = await Promise.all(
      ['info', 'detail'].map((path) =>
        weiboPage.get<Record<string, unknown>>('https://weibo.com/ajax/profile/' + path + query, timeoutMs),
      ),
    );
    for (const body of [info, detail]) {
      if (!isRecord(body)) throw new WeiboApiError('Malformed profile', 'malformed');
      if (body.ok === 0 || body.ok === false) {
        if (/not.?found|deleted|不存在|已注销|用户不存在/i.test(String(body.msg ?? '')))
          return { user: {}, career: { _notFound: true } as WeiboAjaxCareer };
        throw new WeiboApiError('Profile request refused', classifyWeiboFailure({ body }));
      }
      if (!isRecord(body.data)) throw new WeiboApiError('Missing profile data', 'malformed');
    }
    const infoData = info.data as Record<string, unknown>;
    if (!isRecord(infoData.user)) throw new WeiboApiError('Missing user profile', 'malformed');
    return { user: infoData.user, career: detail.data as WeiboAjaxCareer };
  }
  type Envelope =
    | { ok: true; user: WeiboAjaxUser; career: WeiboAjaxCareer }
    | { ok: false; status: number; body?: unknown; rawText?: string };

  let envelope: Envelope;
  try {
    envelope = (await weiboPage.evaluate(
      async ({ u, timeoutMs }) => {
        const headers: { Accept: string; 'X-Requested-With': string } = {
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        };
        const controller: AbortController = new AbortController();
        const timeout: ReturnType<typeof setTimeout> = setTimeout(() => controller.abort(), timeoutMs);

        function isNotFoundBody(body: unknown): boolean {
          const text: string = JSON.stringify(body).toLowerCase();
          return /not.?found|deleted|banned|不存在|已注销|用户不存在|该用户/.test(text);
        }

        type AjaxFetchResult =
          | { ok: false; status: number; body?: unknown; rawText?: string }
          | { ok: true; status: number; body: Record<string, unknown>; notFound: boolean };

        async function fetchJson(path: string): Promise<AjaxFetchResult> {
          const response: Response = await fetch(path, { headers, signal: controller.signal });
          const rawText: string = await response.text();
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

        let infoResult: Awaited<ReturnType<typeof fetchJson>>;
        let detailResult: Awaited<ReturnType<typeof fetchJson>>;
        try {
          [infoResult, detailResult] = await Promise.all([
            fetchJson(`/ajax/profile/info?uid=${u}`),
            fetchJson(`/ajax/profile/detail?uid=${u}`),
          ]);
        } finally {
          clearTimeout(timeout);
        }
        if (!infoResult.ok) return infoResult;
        if (!detailResult.ok) return detailResult;
        const infoJson: Record<string, unknown> = infoResult.body;
        const detailJson: Record<string, unknown> = detailResult.body;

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

        const infoData: Record<string, unknown> =
          infoJson.data && typeof infoJson.data === 'object'
            ? (infoJson.data as Record<string, unknown>)
            : {};
        const user: Record<string, unknown> =
          infoData.user && typeof infoData.user === 'object'
            ? (infoData.user as Record<string, unknown>)
            : {};
        const career: Record<string, unknown> =
          detailJson.data && typeof detailJson.data === 'object'
            ? (detailJson.data as Record<string, unknown>)
            : {};
        return { ok: true as const, user, career };
      },
      { u: uid, timeoutMs },
    )) as Envelope;
  } catch (error: unknown) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new WeiboApiError(`profile request timed out after ${timeoutMs}ms`, 'timeout');
    }
    throw error;
  }

  if (!envelope.ok) {
    const code: ReturnType<typeof classifyWeiboFailure> = classifyWeiboFailure(envelope);
    throw new WeiboApiError(`profile endpoint failed (${code})`, code);
  }
  return { user: envelope.user, career: envelope.career };
}

/** Map weibo.com AJAX responses → StoredUserProfile fields. */
function mapProfile(uid: string, user: WeiboAjaxUser, career: WeiboAjaxCareer): Record<string, unknown> {
  // Require at least screen_name or avatar — otherwise the user is banned/deleted
  // and the API returned no meaningful profile data.
  const screenName: string | undefined = asStr(user.screen_name);
  const avatarUrl: string | undefined = asStr(user.avatar_large ?? user.avatar_hd ?? user.profile_image_url);

  if (!screenName && !avatarUrl) return {};

  // sunshine_credit.level is a label like "阳光信用极好", not a number.
  const sunshineLabel: string | undefined = career.sunshine_credit?.level;

  return {
    uid,
    screenName,
    gender: asStr(user.gender ?? career.gender),
    location: asStr(user.location),
    description: asStr(career.description ?? user.description),
    birthday: asStr(career.birthday),
    education: asStr(career.education?.school),
    workExperience: asStr(career.career?.company ?? career.company),
    sunshineCredit: sunshineLabel
      ? sunshineLabel.includes('极好')
        ? 5
        : sunshineLabel.includes('较好')
          ? 4
          : sunshineLabel.includes('一般')
            ? 3
            : 2
      : undefined,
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

export interface MemberSyncOptions {
  requestTimeoutMs?: number;
  signal?: AbortSignal;
  shouldCancel?: () => boolean | Promise<boolean>;
}

export async function syncGroupMemberList(
  db: ChatDatabase,
  page: WeiboReader,
  accountId: string,
  groupId: string,
  governor?: AccountSessionGovernor,
  options: MemberSyncOptions = {},
): Promise<SyncMembersResult> {
  const startedAt: number = performance.now();
  if (options.signal?.aborted || (await options.shouldCancel?.())) throw new ProfileSyncCanceledError();
  const result: GroupMembersResult = governor
    ? await governor.execute('job', () => queryGroupMembers(page, groupId, options.requestTimeoutMs), {
        malformedIsTransient: true,
      })
    : await queryGroupMembers(page, groupId, options.requestTimeoutMs);
  const fetchedAt: number = performance.now();
  const previousAvatarUrls: Map<string, string | null> = new Map(
    (await db.users.getAvatarUrlsByUids(result.members.map((member) => member.uid))).map((profile) => [
      profile.uid,
      profile.avatarUrl,
    ]),
  );

  const checkCanceled = async (): Promise<void> => {
    if (options.signal?.aborted) throw new ProfileSyncCanceledError();
    const canceled: boolean | undefined = await options.shouldCancel?.();
    if (options.signal?.aborted || canceled) throw new ProfileSyncCanceledError();
  };

  const seeds = new Map<string, Parameters<typeof db.users.seedUserProfiles>[0][number]>();
  for (const member of result.members) {
    const previous: ReturnType<typeof seeds.get> = seeds.get(member.uid);
    seeds.set(member.uid, {
      uid: member.uid,
      screenName: member.screenName ?? previous?.screenName,
      weiboLevel: member.level ?? previous?.weiboLevel,
      verified: member.verified ? 1 : 0,
      avatarUrl: member.profileImageUrl ?? previous?.avatarUrl,
    });
  }
  const rosterUids: string[] = [...new Set([...seeds.keys(), ...result.allUids])].filter(Boolean);
  // Bound each write and cancellation interval. A thousand-member roster must
  // not spend its whole lease on two autocommitted SQL round trips per member.
  for (let index: number = 0; index < rosterUids.length; index += MEMBER_WRITE_BATCH_SIZE) {
    await checkCanceled();
    const uids: string[] = rosterUids.slice(index, index + MEMBER_WRITE_BATCH_SIZE);
    await db.users.upsertGroupMembers(accountId, groupId, uids);
    await checkCanceled();
    await db.users.seedUserProfiles(
      uids.flatMap((uid) => {
        const seed: ReturnType<typeof seeds.get> = seeds.get(uid);
        return seed ? [seed] : [];
      }),
    );
  }
  await checkCanceled();

  const dbMemberCount: number = await db.users.getGroupMemberCount(accountId, groupId);
  const uidsNeedingScrape: string[] = await db.users.listUidsNeedingProfileScrape(
    accountId,
    groupId,
    Date.now() - STALE_PROFILE_MS,
  );
  await checkCanceled();
  log.info(
    {
      accountId,
      groupId,
      rosterCount: rosterUids.length,
      fetchMs: Math.round(fetchedAt - startedAt),
      persistMs: Math.round(performance.now() - fetchedAt),
    },
    'group member list synced',
  );
  try {
    const avatarUrls: string[] = await db.users.listGroupMemberAvatarUrls(accountId, groupId);
    const changedAvatarRequests: { url: string; refresh: boolean }[] = result.members.flatMap((member) => {
      const url: string | undefined = member.profileImageUrl;
      const previousUrl: string | null | undefined = previousAvatarUrls.get(member.uid);
      const previous: string | undefined = previousUrl
        ? avatarCacheIdentity(accountId, previousUrl)
        : undefined;
      const next: string | undefined = url ? avatarCacheIdentity(accountId, url) : undefined;
      return url && previous && next && previous !== next ? [{ url, refresh: true }] : [];
    });
    scheduleAvatarPrefetch(db, accountId, [...avatarUrls, ...changedAvatarRequests]);
  } catch (error: unknown) {
    log.warn(
      { accountId, groupId, errorType: error instanceof Error ? error.name : typeof error },
      'could not queue group avatar prefetch',
    );
  }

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

export interface ProfileScrapeOptions {
  accountId?: string;
  fetchTimeoutMs?: number;
  shouldCancel?: () => boolean | Promise<boolean>;
}

class ProfileSyncCanceledError extends Error {
  constructor() {
    super('profile sync canceled');
    this.name = 'ProfileSyncCanceledError';
  }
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
  weiboPage: WeiboReader,
  uids: string[],
  onProgress?: (done: number, total: number) => void,
  governor?: AccountSessionGovernor,
  options: ProfileScrapeOptions = {},
): Promise<ScrapeProfilesResult> {
  let updated: number = 0;
  let failed: number = 0;
  let skipped: number = 0;

  for (let i: number = 0; i < uids.length; i++) {
    if (await options.shouldCancel?.()) throw new ProfileSyncCanceledError();
    const uid: string = uids[i];
    try {
      const { user, career }: { user: WeiboAjaxUser; career: WeiboAjaxCareer } = governor
        ? await governor.execute('job', () => fetchProfileFromWeibo(weiboPage, uid, options.fetchTimeoutMs), {
            malformedIsTransient: true,
          })
        : await fetchProfileFromWeibo(weiboPage, uid, options.fetchTimeoutMs);
      if (await options.shouldCancel?.()) throw new ProfileSyncCanceledError();
      const profile: Record<string, unknown> = mapProfile(uid, user, career);
      const previousProfile: Record<string, unknown> | undefined = options.accountId
        ? await db.users.getUserProfile(uid)
        : undefined;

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
        if (options.accountId && typeof profile.avatarUrl === 'string') {
          const previousAvatarUrl: string | undefined =
            typeof previousProfile?.avatarUrl === 'string' ? previousProfile.avatarUrl : undefined;
          const previousAvatar: string | undefined = previousAvatarUrl
            ? avatarCacheIdentity(options.accountId, previousAvatarUrl)
            : undefined;
          const nextAvatar: string | undefined = avatarCacheIdentity(options.accountId, profile.avatarUrl);
          const refresh: boolean = Boolean(previousAvatar && nextAvatar && previousAvatar !== nextAvatar);
          if (!previousAvatar || refresh) {
            scheduleAvatarPrefetch(db, options.accountId, [{ url: profile.avatarUrl, refresh }]);
          }
        }
        updated++;
      }
    } catch (err: unknown) {
      if (err instanceof ProfileSyncCanceledError) throw err;
      // Auth, risk-control, rate-limit, timeout, and HTTP errors must reach the
      // durable retry/cooldown boundary. A malformed profile body is scoped to
      // this third-party UID, however: aborting the whole batch here leaves
      // every later member without a profile.
      if (governor && err instanceof WeiboApiError && err.code !== 'malformed') throw err;
      log.warn(
        {
          uid,
          errorType: err instanceof Error ? err.name : typeof err,
          ...(err instanceof WeiboApiError ? { failureCode: err.code } : {}),
        },
        'profile scrape failed',
      );
      failed++;
    }

    onProgress?.(i + 1, uids.length);
    if (i < uids.length - 1) await sleep(profileScrapeDelayMs(governor));
  }

  return { total: uids.length, updated, failed, skipped };
}

/**
 * One BOUNDED profile-sync batch (defect 4). The `members` phase syncs the roster
 * once and returns the uids that still need a full scrape; the `scrape` phase
 * processes at most PROFILE_SCRAPE_BATCH users and advances an index that the
 * caller persists. Each call finishes well under the history-job lease TTL, so a
 * profile sync can never block catch-up, latest polling, or the watchdog — and a
 * crash/reclaim resumes at the persisted index instead of restarting the roster.
 *
 * Every browser operation is deadline-bounded so a hung page cannot wedge the
 * account. Failures propagate to the durable job retry policy; they are never
 * converted into a false successful profile-sync cycle.
 */
export async function runProfileSyncBatch(
  db: ChatDatabase,
  page: WeiboReader,
  accountId: string,
  group: { id: string; name: string },
  batch: ProfileSyncProgress,
  governor?: AccountSessionGovernor,
  controls?: Partial<ProfileSyncBatchControls>,
): Promise<ProfileSyncBatchOutcome> {
  const requestedDeadlineMs: number =
    controls?.deadlineMs ?? Math.max(MEMBER_SYNC_DEADLINE_MS, SCRAPE_BATCH_DEADLINE_MS);
  const quantumDeadlineMs: number = Math.max(1, requestedDeadlineMs);
  const shouldCancel: () => Promise<boolean> = controls?.shouldCancel ?? (async () => false);

  if (await shouldCancel()) return { done: false, next: batch, canceled: true };

  if (batch.phase === 'members') {
    const controller: AbortController = new AbortController();
    const memberDeadlineMs: number = Math.min(MEMBER_SYNC_DEADLINE_MS, quantumDeadlineMs);
    let syncResult: SyncMembersResult;
    try {
      syncResult = await withDeadline(
        syncGroupMemberList(db, page, accountId, group.id, governor, {
          requestTimeoutMs: memberDeadlineMs,
          signal: controller.signal,
          shouldCancel,
        }),
        memberDeadlineMs,
        'profile member-list sync',
        () => controller.abort(),
      );
    } catch (error: unknown) {
      if (error instanceof ProfileSyncCanceledError) {
        return { done: false, next: batch, canceled: true };
      }
      throw error;
    }

    const { apiMemberCount, dbMemberCount, uidsNeedingScrape }: SyncMembersResult = syncResult;
    if (apiMemberCount > dbMemberCount) {
      log.info({ accountId, group: group.name, dbMemberCount, apiMemberCount }, 'member count grew');
    }
    if (uidsNeedingScrape.length === 0) return { done: true };
    log.info(
      { accountId, group: group.name, count: uidsNeedingScrape.length },
      'profile scrape queued (batched)',
    );
    return { done: false, next: { phase: 'scrape', uids: uidsNeedingScrape, index: 0 } };
  }

  // scrape phase — one small batch of users per quantum.
  const batchUids: string[] = batch.uids.slice(batch.index, batch.index + PROFILE_SCRAPE_BATCH);
  if (batchUids.length === 0) return { done: true };

  let weiboPage: WeiboReader | undefined;
  let ownedPage: Page | undefined;
  const usesReusablePage: boolean = !('get' in page) && typeof controls?.acquireWeiboPage === 'function';
  let pageBroken: boolean = false;
  let processed: number = 0;
  const deadlineController: AbortController = new AbortController();
  try {
    await withDeadline(
      (async () => {
        if ('get' in page) {
          weiboPage = page;
        } else if (usesReusablePage) {
          weiboPage = await controls!.acquireWeiboPage!();
        } else {
          ownedPage = await page.context().newPage();
          weiboPage = ownedPage;
          await weiboPage.goto('https://weibo.com', {
            waitUntil: 'domcontentloaded',
            timeout: Math.min(PROFILE_NAVIGATION_TIMEOUT_MS, quantumDeadlineMs),
          });
          await weiboPage.waitForTimeout(1000);
        }
        await scrapeUserProfiles(
          db,
          weiboPage,
          batchUids,
          (done) => {
            processed = done;
          },
          governor,
          {
            accountId,
            fetchTimeoutMs: Math.min(PROFILE_FETCH_TIMEOUT_MS, quantumDeadlineMs),
            shouldCancel: async () => deadlineController.signal.aborted || (await shouldCancel()),
          },
        );
      })(),
      Math.min(SCRAPE_BATCH_DEADLINE_MS, quantumDeadlineMs),
      'profile scrape batch',
      async () => {
        deadlineController.abort();
        pageBroken = true;
        if (usesReusablePage) await controls?.releaseWeiboPage?.(true);
        else await ownedPage?.close();
      },
    );
  } catch (error: unknown) {
    if (error instanceof ProfileSyncCanceledError) {
      return {
        done: false,
        next: { phase: 'scrape', uids: batch.uids, index: batch.index + processed },
        canceled: true,
      };
    }
    if (error instanceof DeadlineExceededError && processed > 0) {
      // The completed prefix is already durable in user_profiles. Persist its
      // index so a consistently slow batch resumes at the first unfinished UID
      // instead of replaying the same prefix until the job retry budget expires.
      return {
        done: false,
        next: { phase: 'scrape', uids: batch.uids, index: batch.index + processed },
      };
    }
    pageBroken = true;
    if (processed > 0) {
      controls?.onPartialProgress?.({
        phase: 'scrape',
        uids: batch.uids,
        index: batch.index + processed,
      });
    }
    throw error;
  } finally {
    if (usesReusablePage) {
      await controls?.releaseWeiboPage?.(pageBroken).catch(() => undefined);
    } else {
      await ownedPage?.close().catch(() => undefined);
    }
  }

  const nextIndex: number = batch.index + batchUids.length;
  if (nextIndex >= batch.uids.length) {
    if (usesReusablePage) await controls?.releaseWeiboPage?.(true).catch(() => undefined);
    log.info({ accountId, group: group.name, total: batch.uids.length }, 'profile sync done (batched)');
    return { done: true };
  }
  return { done: false, next: { phase: 'scrape', uids: batch.uids, index: nextIndex } };
}
