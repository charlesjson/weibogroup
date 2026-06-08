/**
 * Shared URL builders for the Weibo IM / upload / user API.
 *
 * Every caller that constructs a Weibo API URL should go through a function here
 * so the base URLs, `source` constant, and common query parameters are defined
 * in one place. Both the collector (browser-internal fetch) and the viewer
 * (Node-side fetch with stored cookies) use these builders.
 */

export const WEIBO_SOURCE = '209678993';

// ── IM group-chat API ────────────────────────────────────────────────────────

export function queryMessagesUrl(groupId: string, maxMid: string, count: number): URL {
  const url = new URL('https://api.weibo.com/webim/groupchat/query_messages.json');
  url.searchParams.set('convert_emoji', '1');
  url.searchParams.set('query_sender', '1');
  url.searchParams.set('count', String(count));
  url.searchParams.set('id', groupId);
  url.searchParams.set('max_mid', maxMid);
  url.searchParams.set('source', WEIBO_SOURCE);
  stamp(url);
  return url;
}

export function queryContactsUrl(count = 200): URL {
  const url = new URL('https://api.weibo.com/webim/2/direct_messages/contacts.json');
  url.searchParams.set('special_source', '3');
  url.searchParams.set('add_virtual_user', '3,4');
  url.searchParams.set('is_include_group', '0');
  url.searchParams.set('need_back', '0,0');
  url.searchParams.set('is_include_folder', '1');
  url.searchParams.set('count', String(count));
  url.searchParams.set('source', WEIBO_SOURCE);
  stamp(url);
  return url;
}

export function queryPrimaryInfoUrl(): URL {
  const url = new URL('https://api.weibo.com/webim/query_primary_info.json');
  url.searchParams.set('source', WEIBO_SOURCE);
  stamp(url);
  return url;
}

/** Query basic group info (name, member count, etc.) without member details. */
export function queryGroupInfoUrl(groupId: string): URL {
  const url = new URL('https://api.weibo.com/webim/query_group.json');
  url.searchParams.set('is_pc', '1');
  url.searchParams.set('query_member', '1');
  url.searchParams.set('sort_by_jp', '1');
  url.searchParams.set('query_member_count', '5000');
  url.searchParams.set('id', groupId);
  url.searchParams.set('source', WEIBO_SOURCE);
  stamp(url);
  return url;
}

/** Full member-list query (includes `member_infos` and flat `members` arrays). */
export function queryGroupMembersUrl(groupId: string): URL {
  const url = queryGroupInfoUrl(groupId);
  url.searchParams.set('query_all_member', '1');
  return url;
}

export function sendMessageUrl(groupId: string): URL {
  const url = new URL('https://api.weibo.com/webim/groupchat/send_message.json');
  url.searchParams.set('source', WEIBO_SOURCE);
  stamp(url);
  return url;
}

// ── User / profile API ───────────────────────────────────────────────────────

export function queryUserShowUrl(uid: string): URL {
  const url = new URL('https://api.weibo.com/2/users/show.json');
  url.searchParams.set('uid', uid);
  url.searchParams.set('source', WEIBO_SOURCE);
  stamp(url);
  return url;
}

export function queryUserCareerUrl(uid: string): URL {
  const url = new URL('https://api.weibo.com/2/profile/career.json');
  url.searchParams.set('uid', uid);
  url.searchParams.set('source', WEIBO_SOURCE);
  stamp(url);
  return url;
}

// ── Upload / file API ────────────────────────────────────────────────────────

export function metaQueryUrl(fid: string): URL {
  const url = new URL('https://upload.api.weibo.com/2/mss/meta_query.json');
  url.searchParams.set('source', WEIBO_SOURCE);
  url.searchParams.set('fid', fid);
  url.searchParams.set('replace', 'false');
  return url;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Append a cache-busting `t` parameter. */
function stamp(url: URL): void {
  url.searchParams.set('t', String(Date.now()));
}
