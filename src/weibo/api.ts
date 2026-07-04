import type { Page } from 'playwright';
import {
  queryMessagesUrl,
  queryContactsUrl,
  queryPrimaryInfoUrl,
  queryGroupInfoUrl,
  queryGroupMembersUrl,
  queryUserShowUrl,
  queryUserCareerUrl,
  metaQueryUrl,
} from './urls.js';
import { asStr, isRecord } from '../utils/helpers.js';

export interface WeiboMessage {
  id: number | string;
  gid?: number | string;
  time?: number;
  type?: number;
  sub_type?: number;
  media_type?: number;
  recall_status?: number;
  from_uid?: number | string;
  from_user?: Record<string, unknown>;
  content?: string;
  fids?: Array<number | string>;
  pids?: Array<number | string>;
  pic_infos?: unknown[];
  data?: unknown;
  annotations?: unknown;
  [key: string]: unknown;
}

export interface QueryMessagesResult {
  result?: boolean;
  last_read_mid?: number | string;
  messages?: WeiboMessage[];
  group_tips?: unknown[];
  significant_msgs?: WeiboMessage[];
  ts?: number;
  [key: string]: unknown;
}

export interface PrimaryInfoResult {
  profile?: {
    id?: number | string;
    screen_name?: string;
    name?: string;
    profileImageUrl?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** Distinguishable Weibo transport/parse failure so callers can tell an auth /
 *  rate-limit / risk-control response apart from a genuine "no more data" page. */
export class WeiboApiError extends Error {
  readonly code: 'malformed' | 'http' | 'timeout';
  constructor(message: string, code: WeiboApiError['code']) {
    super(message);
    this.name = 'WeiboApiError';
    this.code = code;
  }
}

const DEFAULT_REQUEST_TIMEOUT_MS = Number(process.env.WEIBO_REQUEST_TIMEOUT_MS || 20_000);

export function assertQueryMessagesResult(groupId: string, result: unknown): asserts result is QueryMessagesResult {
  if (!isRecord(result) || !Array.isArray(result.messages)) {
    throw new WeiboApiError(
      `query_messages for group ${groupId} returned no messages array (likely auth/rate-limit/risk-control)`,
      'malformed',
    );
  }
}

export async function fetchJsonInPage<T>(page: Page, url: string, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<T> {
  return page.evaluate(async ({ requestUrl, timeout }) => {
    // A hung Weibo request must not block the account loop indefinitely — abort
    // in-page after the timeout so the rejection surfaces as a normal error.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(requestUrl, {
        credentials: 'include',
        headers: {
          accept: 'application/json, text/plain, */*',
        },
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText} for ${requestUrl}`);
      }

      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }, { requestUrl: url, timeout: timeoutMs }) as Promise<T>;
}

export async function queryGroupMessages(page: Page, groupId: string, maxMid: string, count: number): Promise<QueryMessagesResult> {
  const result = await fetchJsonInPage<QueryMessagesResult>(page, queryMessagesUrl(groupId, maxMid, count).toString());
  // A well-formed response always carries a `messages` array (empty only at the
  // true end of history). A 200 response *without* it means auth expiry, rate
  // limiting, or a risk-control interstitial — never "history exhausted". Throw
  // so history jobs fail/retry instead of sealing themselves as complete (P0-4).
  assertQueryMessagesResult(groupId, result);
  return result;
}

export async function queryContacts(page: Page, count = 200): Promise<unknown> {
  return fetchJsonInPage<unknown>(page, queryContactsUrl(count).toString());
}

export async function queryPrimaryInfo(page: Page): Promise<PrimaryInfoResult> {
  return fetchJsonInPage<PrimaryInfoResult>(page, queryPrimaryInfoUrl().toString());
}

export async function queryGroupInfo(page: Page, groupId: string): Promise<unknown> {
  return fetchJsonInPage<unknown>(page, queryGroupInfoUrl(groupId).toString());
}

export interface GroupMemberInfo {
  uid: string;
  screenName?: string;
  level?: number;
  verified?: boolean;
  profileImageUrl?: string;
}

export interface GroupMembersResult {
  memberCount: number;
  members: GroupMemberInfo[];
  allUids: string[];
}

export async function queryGroupMembers(page: Page, groupId: string): Promise<GroupMembersResult> {
  const result = await fetchJsonInPage<unknown>(page, queryGroupMembersUrl(groupId).toString());
  const data = isRecord(result) ? result : {};
  // Response may wrap in a 'group' key or be flat
  const group = isRecord(data.group) ? data.group : data;
  const memberInfos: unknown[] = Array.isArray(group.member_infos) ? group.member_infos : [];
  // Flat list of every member uid — superset of member_infos (some uids carry no info).
  const allUids: string[] = (Array.isArray(group.members) ? group.members : [])
    .map((v) => String(v))
    .filter((v) => v && v !== 'undefined');
  const memberCount = typeof group.member_count === 'number'
    ? group.member_count
    : Math.max(memberInfos.length, allUids.length);

  const members: GroupMemberInfo[] = memberInfos
    .filter(isRecord)
    .map((m) => ({
      uid: String(m.uid ?? m.id ?? ''),
      screenName: asStr(m.screen_name ?? m.name),
      level: typeof m.level === 'number' ? m.level : undefined,
      verified: Boolean(m.verified),
      profileImageUrl: asStr(m.profile_image_url),
    }))
    .filter((m) => m.uid);

  return { memberCount, members, allUids };
}

export async function queryUserShow(page: Page, uid: string): Promise<unknown> {
  return fetchJsonInPage<unknown>(page, queryUserShowUrl(uid).toString());
}

export async function queryUserCareer(page: Page, uid: string): Promise<unknown> {
  return fetchJsonInPage<unknown>(page, queryUserCareerUrl(uid).toString());
}

export async function queryFileMeta(page: Page, fid: string): Promise<unknown> {
  const url = metaQueryUrl(fid);
  const callback = `__codex_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  url.searchParams.set('callback', callback);

  return page.evaluate(
    ({ requestUrl, callbackName }) =>
      new Promise((resolve, reject) => {
        const script = document.createElement('script');
        const timeout = window.setTimeout(() => {
          script.remove();
          Reflect.deleteProperty(window, callbackName);
          reject(new Error(`Timed out loading ${requestUrl}`));
        }, 15_000);

        Reflect.set(window, callbackName, (payload: unknown) => {
          window.clearTimeout(timeout);
          script.remove();
          Reflect.deleteProperty(window, callbackName);
          resolve(payload);
        });

        script.onerror = () => {
          window.clearTimeout(timeout);
          script.remove();
          Reflect.deleteProperty(window, callbackName);
          reject(new Error(`Failed to load ${requestUrl}`));
        };
        script.src = requestUrl;
        document.head.appendChild(script);
      }),
    { requestUrl: url.toString(), callbackName: callback },
  );
}
