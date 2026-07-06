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

export type WeiboApiErrorCode =
  | 'auth'
  | 'rate-limit'
  | 'risk-control'
  | 'malformed'
  | 'http'
  | 'timeout';

/** Distinguishable Weibo transport/parse failure so callers can tell an auth /
 *  rate-limit / risk-control response apart from a genuine "no more data" page. */
export class WeiboApiError extends Error {
  readonly code: WeiboApiErrorCode;
  constructor(message: string, code: WeiboApiErrorCode) {
    super(message);
    this.name = 'WeiboApiError';
    this.code = code;
  }
}

const DEFAULT_REQUEST_TIMEOUT_MS = Number(process.env.WEIBO_REQUEST_TIMEOUT_MS || 20_000);

export interface WeiboFailureInput {
  status?: number;
  body?: unknown;
  rawText?: string;
}

function lowerFailureText(input: WeiboFailureInput): string {
  const parts: string[] = [];
  if (input.rawText) parts.push(input.rawText);
  if (input.body != null) {
    if (typeof input.body === 'string') {
      parts.push(input.body);
    } else {
      try {
        parts.push(JSON.stringify(input.body));
      } catch {
        parts.push(String(input.body));
      }
    }
  }
  return parts.join('\n').toLowerCase();
}

function failureCode(input: WeiboFailureInput): string | undefined {
  const body = input.body;
  if (!isRecord(body)) return undefined;
  const raw = body.error_code ?? body.errorCode ?? body.code ?? body.errno;
  return raw == null ? undefined : String(raw);
}

export function classifyWeiboFailure(input: WeiboFailureInput): WeiboApiErrorCode {
  const status = input.status;
  const code = failureCode(input);
  const text = lowerFailureText(input);

  if (status === 429 || code === '10023' || code === '10022' || /rate.?limit|too frequent|频繁|稍后再试/.test(text)) {
    return 'rate-limit';
  }

  if (/risk|安全验证|异常|访问受限|visitor|passport\.weibo\.com|verify|captcha|验证/.test(text)) {
    return 'risk-control';
  }

  if (status === 401 || status === 403 || code === '100002' || code === '100006' || /login|required|unauthori[sz]ed|登录|请先登录|未登录/.test(text)) {
    return 'auth';
  }

  if (status && status >= 400) return 'http';
  return 'malformed';
}

function failureMessage(fallback: string, input: WeiboFailureInput): string {
  const body = input.body;
  if (isRecord(body)) {
    const message = body.error ?? body.msg ?? body.message ?? body.error_description;
    if (message != null) return String(message);
  }
  return input.rawText || fallback;
}

export function assertQueryMessagesResult(groupId: string, result: unknown): asserts result is QueryMessagesResult {
  if (!isRecord(result) || !Array.isArray(result.messages)) {
    const code = classifyWeiboFailure({ body: result });
    throw new WeiboApiError(
      `query_messages for group ${groupId} returned no messages array (${code})`,
      code,
    );
  }
}

export function assertPrimaryInfoResult(result: unknown): asserts result is PrimaryInfoResult {
  if (!isRecord(result) || !isRecord(result.profile)) {
    const code = classifyWeiboFailure({ body: result });
    throw new WeiboApiError(`primary info response did not include a profile (${code})`, code);
  }
}

export function assertContactsResult(result: unknown): asserts result is { contacts: unknown[] } {
  if (!isRecord(result) || !Array.isArray(result.contacts)) {
    const code = classifyWeiboFailure({ body: result });
    throw new WeiboApiError(`contacts response did not include a contacts array (${code})`, code);
  }
}

interface PageFetchResult {
  ok: boolean;
  status: number;
  statusText: string;
  text: string;
  timeout?: boolean;
  networkError?: string;
}

export async function fetchJsonInPage<T>(page: Page, url: string, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<T> {
  const result = await page.evaluate(async ({ requestUrl, timeout }) => {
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

      return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        text: await response.text(),
      };
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return { ok: false, status: 0, statusText: 'timeout', text: '', timeout: true };
      }
      return {
        ok: false,
        status: 0,
        statusText: 'network error',
        text: error instanceof Error ? error.message : String(error),
        networkError: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
    }
  }, { requestUrl: url, timeout: timeoutMs }) as PageFetchResult;

  if (result.timeout) {
    throw new WeiboApiError(`request timed out after ${timeoutMs}ms for ${url}`, 'timeout');
  }
  if (result.networkError) {
    throw new WeiboApiError(result.networkError, 'http');
  }

  let parsed: unknown = null;
  try {
    parsed = result.text ? JSON.parse(result.text) : null;
  } catch {
    const code = classifyWeiboFailure({ status: result.status, rawText: result.text });
    throw new WeiboApiError(result.text || `HTTP ${result.status} ${result.statusText} for ${url}`, code);
  }

  if (!result.ok) {
    const input = { status: result.status, body: parsed, rawText: result.text };
    throw new WeiboApiError(failureMessage(`HTTP ${result.status} ${result.statusText} for ${url}`, input), classifyWeiboFailure(input));
  }

  return parsed as T;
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
  const result = await fetchJsonInPage<unknown>(page, queryContactsUrl(count).toString());
  assertContactsResult(result);
  return result;
}

export async function queryPrimaryInfo(page: Page): Promise<PrimaryInfoResult> {
  const result = await fetchJsonInPage<unknown>(page, queryPrimaryInfoUrl().toString());
  assertPrimaryInfoResult(result);
  return result;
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
  if (
    !Array.isArray(group.member_infos)
    && !Array.isArray(group.members)
    && typeof group.member_count !== 'number'
  ) {
    const code = classifyWeiboFailure({ body: result });
    throw new WeiboApiError(`group members for group ${groupId} did not include member data (${code})`, code);
  }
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
