import type { Page } from 'playwright';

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

const source = '209678993';

export async function fetchJsonInPage<T>(page: Page, url: string): Promise<T> {
  return page.evaluate(async (requestUrl) => {
    const response = await fetch(requestUrl, {
      credentials: 'include',
      headers: {
        accept: 'application/json, text/plain, */*',
      },
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText} for ${requestUrl}`);
    }

    return response.json();
  }, url) as Promise<T>;
}

export async function queryGroupMessages(page: Page, groupId: string, maxMid: string, count: number): Promise<QueryMessagesResult> {
  const url = new URL('https://api.weibo.com/webim/groupchat/query_messages.json');
  url.searchParams.set('convert_emoji', '1');
  url.searchParams.set('query_sender', '1');
  url.searchParams.set('count', String(count));
  url.searchParams.set('id', groupId);
  url.searchParams.set('max_mid', maxMid);
  url.searchParams.set('source', source);
  url.searchParams.set('t', String(Date.now()));

  return fetchJsonInPage<QueryMessagesResult>(page, url.toString());
}

export async function queryContacts(page: Page, count = 200): Promise<unknown> {
  const url = new URL('https://api.weibo.com/webim/2/direct_messages/contacts.json');
  url.searchParams.set('special_source', '3');
  url.searchParams.set('add_virtual_user', '3,4');
  url.searchParams.set('is_include_group', '0');
  url.searchParams.set('need_back', '0,0');
  url.searchParams.set('is_include_folder', '1');
  url.searchParams.set('count', String(count));
  url.searchParams.set('source', source);
  url.searchParams.set('t', String(Date.now()));

  return fetchJsonInPage<unknown>(page, url.toString());
}

export async function queryPrimaryInfo(page: Page): Promise<PrimaryInfoResult> {
  const url = new URL('https://api.weibo.com/webim/query_primary_info.json');
  url.searchParams.set('source', source);
  url.searchParams.set('t', String(Date.now()));

  return fetchJsonInPage<PrimaryInfoResult>(page, url.toString());
}

export async function queryGroupInfo(page: Page, groupId: string): Promise<unknown> {
  const url = new URL('https://api.weibo.com/webim/query_group.json');
  url.searchParams.set('is_pc', '1');
  url.searchParams.set('query_member', '1');
  url.searchParams.set('sort_by_jp', '1');
  url.searchParams.set('query_member_count', '5000');
  url.searchParams.set('id', groupId);
  url.searchParams.set('source', source);
  url.searchParams.set('t', String(Date.now()));

  return fetchJsonInPage<unknown>(page, url.toString());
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

function asString(v: unknown): string | undefined {
  return v == null ? undefined : String(v);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export async function queryGroupMembers(page: Page, groupId: string): Promise<GroupMembersResult> {
  const url = new URL('https://api.weibo.com/webim/query_group.json');
  url.searchParams.set('is_pc', '1');
  url.searchParams.set('query_member', '1');
  url.searchParams.set('sort_by_jp', '1');
  url.searchParams.set('query_member_count', '5000');
  // Without query_all_member the API only returns a ~20-member preview slice in
  // member_infos. With it, member_infos covers the full roster and `members`
  // lists every member uid (observed: 988 infos / 1000 uids for a 1000-member group).
  url.searchParams.set('query_all_member', '1');
  url.searchParams.set('id', groupId);
  url.searchParams.set('source', source);
  url.searchParams.set('t', String(Date.now()));

  const result = await fetchJsonInPage<unknown>(page, url.toString());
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
      screenName: asString(m.screen_name ?? m.name),
      level: typeof m.level === 'number' ? m.level : undefined,
      verified: Boolean(m.verified),
      profileImageUrl: asString(m.profile_image_url),
    }))
    .filter((m) => m.uid);

  return { memberCount, members, allUids };
}

export async function queryUserShow(page: Page, uid: string): Promise<unknown> {
  const url = new URL('https://api.weibo.com/2/users/show.json');
  url.searchParams.set('uid', uid);
  url.searchParams.set('source', source);
  url.searchParams.set('t', String(Date.now()));
  return fetchJsonInPage<unknown>(page, url.toString());
}

export async function queryUserCareer(page: Page, uid: string): Promise<unknown> {
  const url = new URL('https://api.weibo.com/2/profile/career.json');
  url.searchParams.set('uid', uid);
  url.searchParams.set('source', source);
  url.searchParams.set('t', String(Date.now()));
  return fetchJsonInPage<unknown>(page, url.toString());
}

export async function queryFileMeta(page: Page, fid: string): Promise<unknown> {
  const callback = `__codex_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const url = new URL('https://upload.api.weibo.com/2/mss/meta_query.json');
  url.searchParams.set('source', source);
  url.searchParams.set('fid', fid);
  url.searchParams.set('replace', 'false');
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
