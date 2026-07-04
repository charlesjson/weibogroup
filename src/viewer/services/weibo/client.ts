import type { GroupUpdateEvent } from '../../../types.js';
import type { ViewerContext } from '../../context.js';
import { WeiboApiError } from '../../../weibo/api.js';
import { createCookieWeiboGateway } from '../../../weibo/gateway.js';
import { sendMessageUrl } from '../../../weibo/urls.js';
import { persistBatch } from '../../../weibo/persist.js';
import { cookieHeaderFor } from './cookies.js';

/**
 * Fetch JSON from a Weibo chat endpoint using the account's stored cookies.
 * Throws with a useful message when cookies are missing or the response is not
 * valid JSON / not OK.
 */
export async function fetchWeiboJson(
  context: ViewerContext,
  accountId: string,
  requestUrl: URL,
  init?: { method?: string; body?: string; contentType?: string },
): Promise<any> {
  const account = await context.db.accounts.getAccount(accountId);
  if (!account) throw new Error('Account not found');

  const cookie = cookieHeaderFor(account, requestUrl);
  if (!cookie) throw new Error('No saved Weibo cookies for this account. Run collector after logging in.');

  const response = await fetch(requestUrl, {
    method: init?.method || 'GET',
    headers: {
      cookie,
      referer: 'https://api.weibo.com/chat',
      'user-agent': 'Mozilla/5.0',
      accept: 'application/json, text/plain, */*',
      ...(init?.contentType ? { 'content-type': init.contentType } : {}),
    },
    body: init?.body,
  });

  const raw = await response.text();
  let parsed: any = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    throw new Error(raw || `HTTP ${response.status} ${response.statusText}`);
  }

  if (!response.ok) throw new Error(parsed?.error || `HTTP ${response.status} ${response.statusText}`);
  return parsed;
}

export async function syncLatestGroupMessages(context: ViewerContext, accountId: string, groupId: string): Promise<{ newestMessageId?: string; lastMessageTime?: number }> {
  const gateway = createCookieWeiboGateway(context.db, accountId);
  const result = await gateway.queryMessages(groupId, '0', 20);
  const messages = result.messages || [];

  // Viewer-triggered sync never raises alerts (matches pre-policy behavior:
  // only the collector's live pipelines feed the alert outbox).
  const p = await persistBatch(context.db, accountId, groupId, messages, { source: 'viewer-sync', alertEligible: false });
  return { newestMessageId: p.newestMid, lastMessageTime: p.lastMessageTime };
}

export async function fetchOlderGroupMessages(
  context: ViewerContext,
  accountId: string,
  groupId: string,
  count: number,
): Promise<{ fetched: number; oldestMid?: string; exhausted: boolean }> {
  const state = await context.db.groups.getState(accountId, groupId);
  const maxMid = state.oldestMid || await context.db.messages.oldestMessageId(accountId, groupId) || '0';
  const gateway = createCookieWeiboGateway(context.db, accountId);
  const result = await gateway.queryMessages(groupId, maxMid, count);
  const messages = result.messages || [];

  if (!messages.length) return { fetched: 0, oldestMid: maxMid, exhausted: true };

  const p = await persistBatch(context.db, accountId, groupId, messages, { source: 'viewer-older', alertEligible: false });

  if (p.oldestMid && p.oldestMid !== maxMid) {
    await context.db.groups.updateState(accountId, groupId, {
      oldestMid: p.oldestMid,
      lastHistoryAt: Math.floor(Date.now() / 1000),
    });
  }

  return {
    fetched: messages.length,
    oldestMid: p.oldestMid,
    exhausted: !p.oldestMid || p.oldestMid === maxMid,
  };
}

export async function sendGroupTextMessage(context: ViewerContext, accountId: string, groupId: string, content: string): Promise<GroupUpdateEvent> {
  const url = sendMessageUrl(groupId);

  const body = new URLSearchParams({
    id: groupId,
    fids: '0',
    content,
    media_type: '0',
    annotations: JSON.stringify({}),
  });

  const result = await fetchWeiboJson(context, accountId, url, {
    method: 'POST',
    body: body.toString(),
    contentType: 'application/x-www-form-urlencoded; charset=UTF-8',
  });

  if (result?.error) throw new Error(String(result.error));

  const synced = await syncLatestGroupMessages(context, accountId, groupId).catch(() => ({
    newestMessageId: result?.mid == null ? undefined : String(result.mid),
    lastMessageTime: undefined,
  }));

  return {
    type: 'group-updated',
    accountId,
    groupId,
    newestMessageId: synced.newestMessageId ?? (result?.mid == null ? undefined : String(result.mid)),
    lastMessageTime: synced.lastMessageTime,
    source: 'viewer-send',
  };
}
