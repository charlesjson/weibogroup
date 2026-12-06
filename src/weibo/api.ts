import { isMessageId } from '../utils/message-id.js';
import type { Page } from 'playwright';
import type { ApiReader } from './go-session.js';
export type WeiboReader = Page | ApiReader;
import {
  queryMessagesUrl,
  queryContactsUrl,
  queryJoinGroupsUrl,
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
  | 'permission'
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

const DEFAULT_REQUEST_TIMEOUT_MS: number = Number(process.env.WEIBO_REQUEST_TIMEOUT_MS || 20_000);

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
  const body: unknown = input.body;
  if (!isRecord(body)) return undefined;
  const raw: unknown = body.error_code ?? body.errorCode ?? body.code ?? body.errno;
  return raw == null ? undefined : String(raw);
}

export function classifyWeiboFailure(input: WeiboFailureInput): WeiboApiErrorCode {
  const status: number | undefined = input.status;
  const code: string | undefined = failureCode(input);
  const text: string = lowerFailureText(input);

  if (
    status === 429 ||
    code === '10023' ||
    code === '10022' ||
    /rate.?limit|too frequent|频繁|稍后再试/.test(text)
  ) {
    return 'rate-limit';
  }

  if (/risk|安全验证|异常|访问受限|visitor|passport\.weibo\.com|verify|captcha|验证/.test(text)) {
    return 'risk-control';
  }

  if (
    status === 401 ||
    status === 403 ||
    code === '100002' ||
    code === '100006' ||
    /login|required|unauthori[sz]ed|登录|请先登录|未登录/.test(text)
  ) {
    return 'auth';
  }

  if (status && status >= 400) return 'http';
  return 'malformed';
}

export function assertQueryMessagesResult(
  groupId: string,
  result: unknown,
): asserts result is QueryMessagesResult {
  if (
    !isRecord(result) ||
    !Array.isArray(result.messages) ||
    result.result === false ||
    result.error_code != null
  ) {
    const code = classifyWeiboFailure({ body: result });
    throw new WeiboApiError(
      `query_messages for group ${groupId} returned an invalid envelope (${code})`,
      code,
    );
  }
  if (
    result.messages.some(
      (m) =>
        !isRecord(m) ||
        (m.content != null && typeof m.content !== 'string') ||
        !isMessageId(m.id ?? m.mid) ||
        (m.gid != null && String(m.gid) !== groupId),
    )
  )
    throw new WeiboApiError(`Invalid message row for group ${groupId}`, 'malformed');
}

export function assertPrimaryInfoResult(result: unknown): asserts result is PrimaryInfoResult {
  if (!isRecord(result) || !isRecord(result.profile)) {
    const code: WeiboApiErrorCode = classifyWeiboFailure({ body: result });
    throw new WeiboApiError(`primary info response did not include a profile (${code})`, code);
  }
}

export function assertContactsResult(result: unknown): asserts result is { contacts: unknown[] } {
  if (!isRecord(result) || !Array.isArray(result.contacts)) {
    const code: WeiboApiErrorCode = classifyWeiboFailure({ body: result });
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

export async function fetchJsonInPage<T>(
  page: WeiboReader,
  url: string,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<T> {
  if ('get' in page) return page.get<T>(url, timeoutMs);
  const result = (await page.evaluate(
    async ({ requestUrl, timeout }) => {
      // A hung Weibo request must not block the account loop indefinitely — abort
      // in-page after the timeout so the rejection surfaces as a normal error.
      const controller: AbortController = new AbortController();
      const timer: ReturnType<typeof setTimeout> = setTimeout(() => controller.abort(), timeout);
      try {
        const response: Response = await fetch(requestUrl, {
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
      } catch (error: unknown) {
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
    },
    { requestUrl: url, timeout: timeoutMs },
  )) as PageFetchResult;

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
    const code: WeiboApiErrorCode = classifyWeiboFailure({ status: result.status, rawText: result.text });
    throw new WeiboApiError(`Weibo returned non-JSON data (HTTP ${result.status}, ${code})`, code);
  }

  if (!result.ok) {
    const input: { status: number; body: unknown; rawText: string } = {
      status: result.status,
      body: parsed,
      rawText: result.text,
    };
    const code: WeiboApiErrorCode = classifyWeiboFailure(input);
    throw new WeiboApiError(`Weibo request failed (HTTP ${result.status}, ${code})`, code);
  }

  return parsed as T;
}

export async function queryGroupMessages(
  page: WeiboReader,
  groupId: string,
  maxMid: string,
  count: number,
): Promise<QueryMessagesResult> {
  const result = await fetchJsonInPage<QueryMessagesResult>(
    page,
    queryMessagesUrl(groupId, maxMid, count).toString(),
  );
  // A well-formed response always carries a `messages` array (empty only at the
  // true end of history). A 200 response *without* it means auth expiry, rate
  // limiting, or a risk-control interstitial — never "history exhausted". Throw
  // so history jobs fail/retry instead of sealing themselves as complete (P0-4).
  assertQueryMessagesResult(groupId, result);
  return result;
}

export async function queryContacts(page: WeiboReader, count = 200): Promise<unknown> {
  const result = await fetchJsonInPage<unknown>(page, queryContactsUrl(count).toString());
  assertContactsResult(result);
  return result;
}

export async function queryJoinGroups(page: WeiboReader): Promise<unknown> {
  return fetchJsonInPage<unknown>(page, queryJoinGroupsUrl().toString());
}

export async function queryPrimaryInfo(page: WeiboReader): Promise<PrimaryInfoResult> {
  const result = await fetchJsonInPage<unknown>(page, queryPrimaryInfoUrl().toString());
  assertPrimaryInfoResult(result);
  return result;
}

export async function queryGroupInfo(page: WeiboReader, groupId: string): Promise<unknown> {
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

export async function queryGroupMembers(
  page: WeiboReader,
  groupId: string,
  timeoutMs?: number,
): Promise<GroupMembersResult> {
  const result = await fetchJsonInPage<unknown>(page, queryGroupMembersUrl(groupId).toString(), timeoutMs);
  const data: Record<string, unknown> = isRecord(result) ? result : {};
  // Response may wrap in a 'group' key or be flat
  const group: Record<string, unknown> = isRecord(data.group) ? data.group : data;
  if (
    !Array.isArray(group.member_infos) &&
    !Array.isArray(group.members) &&
    typeof group.member_count !== 'number'
  ) {
    const code: WeiboApiErrorCode = classifyWeiboFailure({ body: result });
    throw new WeiboApiError(`group members for group ${groupId} did not include member data (${code})`, code);
  }
  const memberInfos: unknown[] = Array.isArray(group.member_infos) ? group.member_infos : [];
  // Flat list of every member uid — superset of member_infos (some uids carry no info).
  const rawMembers: unknown[] = Array.isArray(group.members) ? group.members : [];
  const allUids: string[] = rawMembers.map((v) => String(v)).filter((v) => v && v !== 'undefined');
  const memberCount: number =
    typeof group.member_count === 'number'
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

export async function queryUserShow(page: WeiboReader, uid: string): Promise<unknown> {
  return fetchJsonInPage<unknown>(page, queryUserShowUrl(uid).toString());
}

export async function queryUserCareer(page: WeiboReader, uid: string): Promise<unknown> {
  return fetchJsonInPage<unknown>(page, queryUserCareerUrl(uid).toString());
}

export async function queryFileMeta(page: WeiboReader, fid: string): Promise<unknown> {
  const url: URL = metaQueryUrl(fid);
  if ('get' in page) {
    url.searchParams.set('callback', 'weiboMeta');
    return page.get(url.href, 15000);
  }
  const callback: string = `__codex_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  url.searchParams.set('callback', callback);

  return page.evaluate(
    ({ requestUrl, callbackName }) =>
      new Promise<unknown>((resolve, reject: (reason?: unknown) => void) => {
        const script: HTMLScriptElement = document.createElement('script');
        const timeout: number = window.setTimeout(() => {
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
