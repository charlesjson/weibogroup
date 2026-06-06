import { normalizeMessage } from '../../normalizer.js';
import type { GroupUpdateEvent } from '../../event-bus.js';
import type { ViewerContext } from '../context.js';

function isAllowedAssetUrl(assetUrl: URL): boolean {
  return assetUrl.hostname === 'upload.api.weibo.com' || assetUrl.hostname.endsWith('.sinaimg.cn') || assetUrl.hostname.endsWith('.weibo.com');
}

function cookieHeaderFor(account: Record<string, unknown>, assetUrl: URL): string {
  const raw = account.cookiesJson;
  if (!raw) return '';
  const cookies = JSON.parse(String(raw)) as Array<{ name?: string; value?: string; domain?: string; expires?: number }>;
  const now = Date.now() / 1000;

  return cookies
    .filter((cookie) => {
      if (!cookie.name || cookie.value == null) return false;
      if (cookie.expires && cookie.expires > 0 && cookie.expires < now) return false;
      const domain = (cookie.domain || '').replace(/^\./, '');
      return assetUrl.hostname === domain || assetUrl.hostname.endsWith(`.${domain}`);
    })
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
}

function requiresWeiboCookie(assetUrl: URL): boolean {
  return assetUrl.hostname === 'upload.api.weibo.com' || assetUrl.hostname.endsWith('.weibo.com');
}

export async function fetchWeiboJson(
  context: ViewerContext,
  accountId: string,
  requestUrl: URL,
  init?: { method?: string; body?: string; contentType?: string },
): Promise<any> {
  const account = context.db.getAccount(accountId);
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
  const url = new URL('https://api.weibo.com/webim/groupchat/query_messages.json');
  url.searchParams.set('convert_emoji', '1');
  url.searchParams.set('query_sender', '1');
  url.searchParams.set('count', '20');
  url.searchParams.set('id', groupId);
  url.searchParams.set('max_mid', '0');
  url.searchParams.set('source', '209678993');
  url.searchParams.set('t', String(Date.now()));

  const result = await fetchWeiboJson(context, accountId, url);
  const messages = Array.isArray(result?.messages) ? result.messages : [];
  let newestMessageId: string | undefined;
  let lastMessageTime: number | undefined;

  for (const raw of messages) {
    const normalized = normalizeMessage(accountId, groupId, raw);
    if (normalized.user) context.db.upsertUser(normalized.user);
    context.db.upsertMessage(normalized.message);
    for (const asset of normalized.assets) context.db.upsertAsset(asset);

    const messageId = String(normalized.message.messageId);
    const messageTime = normalized.message.messageTime;
    if (!newestMessageId || BigInt(messageId) > BigInt(newestMessageId)) newestMessageId = messageId;
    if (typeof messageTime === 'number' && (!lastMessageTime || messageTime > lastMessageTime)) lastMessageTime = messageTime;
  }

  return { newestMessageId, lastMessageTime };
}

export async function fetchOlderGroupMessages(
  context: ViewerContext,
  accountId: string,
  groupId: string,
  count: number,
): Promise<{ fetched: number; oldestMid?: string; exhausted: boolean }> {
  const state = context.db.getState(accountId, groupId);
  const maxMid = state.oldestMid || context.db.oldestMessageId(accountId, groupId) || '0';
  const url = new URL('https://api.weibo.com/webim/groupchat/query_messages.json');
  url.searchParams.set('convert_emoji', '1');
  url.searchParams.set('query_sender', '1');
  url.searchParams.set('count', String(count));
  url.searchParams.set('id', groupId);
  url.searchParams.set('max_mid', maxMid);
  url.searchParams.set('source', '209678993');
  url.searchParams.set('t', String(Date.now()));

  const result = await fetchWeiboJson(context, accountId, url);
  const messages = Array.isArray(result?.messages) ? result.messages : [];
  if (!messages.length) return { fetched: 0, oldestMid: maxMid, exhausted: true };

  let oldestMid: string | undefined;
  for (const raw of messages) {
    const normalized = normalizeMessage(accountId, groupId, raw);
    if (normalized.user) context.db.upsertUser(normalized.user);
    context.db.upsertMessage(normalized.message);
    for (const asset of normalized.assets) context.db.upsertAsset(asset);
    const messageId = String(normalized.message.messageId);
    if (!oldestMid || BigInt(messageId) < BigInt(oldestMid)) oldestMid = messageId;
  }

  if (oldestMid && oldestMid !== maxMid) {
    context.db.updateState(accountId, groupId, {
      oldestMid,
      lastHistoryAt: Math.floor(Date.now() / 1000),
    });
  }

  return {
    fetched: messages.length,
    oldestMid,
    exhausted: !oldestMid || oldestMid === maxMid,
  };
}

export async function sendGroupTextMessage(context: ViewerContext, accountId: string, groupId: string, content: string): Promise<GroupUpdateEvent> {
  const url = new URL('https://api.weibo.com/webim/groupchat/send_message.json');
  url.searchParams.set('source', '209678993');
  url.searchParams.set('t', String(Date.now()));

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

function parseJsonOrJsonp(raw: string): unknown {
  if (!raw) return null;
  const jsonpMatch = raw.match(/^\s*\w[\w.]*\s*\((.+)\)\s*;?\s*$/s);
  return JSON.parse(jsonpMatch ? jsonpMatch[1] : raw);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function fetchFidMeta(
  context: ViewerContext,
  accountId: string,
  fid: string,
): Promise<Record<string, unknown>> {
  const account = context.db.getAccount(accountId);
  if (!account) throw new Error('Account not found');

  const url = new URL('https://upload.api.weibo.com/2/mss/meta_query.json');
  url.searchParams.set('source', '209678993');
  url.searchParams.set('fid', fid);
  url.searchParams.set('replace', 'false');

  const cookie = cookieHeaderFor(account, url);
  if (!cookie) throw new Error('No cookies for account');

  const response = await fetch(url, {
    headers: {
      cookie,
      referer: 'https://api.weibo.com/chat',
      'user-agent': 'Mozilla/5.0',
      accept: 'application/json, */*',
    },
  });

  const raw = await response.text();
  const parsed = parseJsonOrJsonp(raw);
  if (!isRecord(parsed)) throw new Error(`Unexpected response: ${raw.slice(0, 100)}`);
  return parsed;
}

export interface FidRefetchResult {
  total: number;
  updated: number;
  failed: number;
}

export async function refetchMissingFidMeta(context: ViewerContext): Promise<FidRefetchResult> {
  const broken = context.db.listBrokenFidAssets();
  if (broken.length === 0) return { total: 0, updated: 0, failed: 0 };

  console.log(`[fid-refetch] ${broken.length} fid asset(s) with no URL — fetching metadata`);
  let updated = 0;
  let failed = 0;

  for (const asset of broken) {
    try {
      const meta = await fetchFidMeta(context, asset.accountId, asset.assetKey);
      const thumbUrl = meta.thumbnail_600 ?? meta.thumbnail_240;
      if (thumbUrl) {
        context.db.upsertAsset({
          accountId: asset.accountId,
          groupId: asset.groupId,
          messageId: asset.messageId,
          assetType: 'fid',
          assetKey: asset.assetKey,
          url: String(thumbUrl),
          title: meta.filename ? String(meta.filename) : undefined,
          rawJson: meta,
        });
        updated++;
      } else {
        failed++;
      }
    } catch {
      failed++;
    }
    // Small delay to avoid hammering the API
    await new Promise((resolve) => setTimeout(resolve, 120));
  }

  console.log(`[fid-refetch] done — updated=${updated} failed=${failed}`);
  return { total: broken.length, updated, failed };
}

function isCacheableHost(assetUrl: URL): boolean {
  return assetUrl.hostname.endsWith('.sinaimg.cn');
}

export async function proxyAsset(
  context: ViewerContext,
  accountId: string,
  rawUrl: string,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  const account = context.db.getAccount(accountId);
  if (!account) throw new Error('Account not found');

  const assetUrl = new URL(rawUrl);
  if (!isAllowedAssetUrl(assetUrl)) throw new Error('Asset host is not allowed');

  const cacheable = isCacheableHost(assetUrl);
  if (cacheable) {
    const cached = await context.assetCache.get(rawUrl);
    if (cached) {
      return {
        status: 200,
        headers: { 'content-type': cached.contentType, 'cache-control': 'private, max-age=3600' },
        body: cached.data,
      };
    }
  }

  const cookie = cookieHeaderFor(account, assetUrl);
  if (requiresWeiboCookie(assetUrl) && !cookie) throw new Error('No saved Weibo cookies for this account. Run collector after logging in.');

  if (assetUrl.hostname === 'upload.api.weibo.com' && assetUrl.pathname.includes('/msget_thumbnail')) {
    if (!assetUrl.searchParams.has('source')) assetUrl.searchParams.set('source', '209678993');
    if (!assetUrl.searchParams.has('imageType')) assetUrl.searchParams.set('imageType', 'origin');
  }

  const upstream = await fetch(assetUrl, {
    headers: {
      cookie,
      referer: 'https://api.weibo.com/chat',
      origin: 'https://api.weibo.com',
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'sec-fetch-dest': 'image',
      'sec-fetch-mode': 'no-cors',
      'sec-fetch-site': 'same-site',
    },
  });

  const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
  const isImage = contentType.startsWith('image/');
  const body = Buffer.from(await upstream.arrayBuffer());

  if (cacheable && upstream.status === 200 && isImage) {
    context.assetCache.set(rawUrl, { contentType, data: body }).catch(() => undefined);
  }

  return {
    status: upstream.status,
    headers: {
      'content-type': contentType,
      'cache-control': isImage ? 'private, max-age=3600' : 'no-store',
    },
    body,
  };
}
