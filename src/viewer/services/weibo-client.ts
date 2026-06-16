import type { GroupUpdateEvent } from '../../types.js';
import type { ViewerContext } from '../context.js';
import { rootLogger } from '../../logger.js';
import { isRecord } from '../../utils/helpers.js';
import { queryMessagesUrl, sendMessageUrl, metaQueryUrl } from '../../weibo/urls.js';
import { persistBatch } from '../../weibo/persist.js';

const log = rootLogger.child({ module: 'weibo-client' });

// ── Cookie helpers (viewer-specific — collector uses browser cookies) ─────────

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
  const account = await context.db.getAccount(accountId);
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

// ── Message sync / fetch (shared persistBatch replaces inline loops) ──────────

export async function syncLatestGroupMessages(context: ViewerContext, accountId: string, groupId: string): Promise<{ newestMessageId?: string; lastMessageTime?: number }> {
  const url = queryMessagesUrl(groupId, '0', 20);
  const result = await fetchWeiboJson(context, accountId, url);
  const messages = Array.isArray(result?.messages) ? result.messages : [];

  const p = await persistBatch(context.db, accountId, groupId, messages);
  return { newestMessageId: p.newestMid, lastMessageTime: p.lastMessageTime };
}

export async function fetchOlderGroupMessages(
  context: ViewerContext,
  accountId: string,
  groupId: string,
  count: number,
): Promise<{ fetched: number; oldestMid?: string; exhausted: boolean }> {
  const state = await context.db.getState(accountId, groupId);
  const maxMid = state.oldestMid || await context.db.oldestMessageId(accountId, groupId) || '0';
  const url = queryMessagesUrl(groupId, maxMid, count);
  const result = await fetchWeiboJson(context, accountId, url);
  const messages = Array.isArray(result?.messages) ? result.messages : [];

  if (!messages.length) return { fetched: 0, oldestMid: maxMid, exhausted: true };

  const p = await persistBatch(context.db, accountId, groupId, messages);

  if (p.oldestMid && p.oldestMid !== maxMid) {
    await context.db.updateState(accountId, groupId, {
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

// ── Fid metadata repair ──────────────────────────────────────────────────────

function parseJsonOrJsonp(raw: string): unknown {
  if (!raw) return null;
  const jsonpMatch = raw.match(/^\s*\w[\w.]*\s*\((.+)\)\s*;?\s*$/s);
  return JSON.parse(jsonpMatch ? jsonpMatch[1] : raw);
}

async function fetchFidMeta(
  context: ViewerContext,
  accountId: string,
  fid: string,
): Promise<Record<string, unknown>> {
  const account = await context.db.getAccount(accountId);
  if (!account) throw new Error('Account not found');

  const url = metaQueryUrl(fid);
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
  const broken = await context.db.listBrokenFidAssets();
  if (broken.length === 0) return { total: 0, updated: 0, failed: 0 };

  log.info({ count: broken.length }, 'fid asset(s) with no URL — fetching metadata');
  let updated = 0;
  let failed = 0;

  for (const asset of broken) {
    try {
      const meta = await fetchFidMeta(context, asset.accountId, asset.assetKey);
      // Use msget (original file) instead of msget_thumbnail so the
      // frontend always gets the original resolution.  The msget_thumbnail
      // URL caps at 600px even with imageType=origin.
      const msgetUrl = `https://upload.api.weibo.com/2/mss/msget?fid=${encodeURIComponent(asset.assetKey)}&source=209678993`;
      await context.db.upsertAsset({
        accountId: asset.accountId,
        groupId: asset.groupId,
        messageId: asset.messageId,
        assetType: 'fid',
        assetKey: asset.assetKey,
        url: msgetUrl,
        title: meta.filename ? String(meta.filename) : undefined,
        rawJson: meta,
      });
      updated++;
    } catch {
      failed++;
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }

  log.info({ updated, failed }, 'fid-refetch done');
  return { total: broken.length, updated, failed };
}

// ── Asset proxy (viewer-specific — needs cookie + cache) ─────────────────────

function isCacheableHost(assetUrl: URL): boolean {
  if (assetUrl.hostname.endsWith('.sinaimg.cn')) return true;
  if (assetUrl.hostname === 'upload.api.weibo.com' && assetUrl.pathname.includes('/mss/msget')) return true;
  return false;
}

function isAllowedAssetUrl(assetUrl: URL): boolean {
  return assetUrl.hostname === 'upload.api.weibo.com' || assetUrl.hostname.endsWith('.sinaimg.cn') || assetUrl.hostname.endsWith('.weibo.com');
}

const TRANSIENT_STATUSES = new Set([418, 429, 500, 502, 503, 504]);

const MAX_CONCURRENT_FETCHES = 3;
const FETCH_SLOT_TIMEOUT_MS = 15_000;
let activeFetches = 0;
let waiterSeq = 0;
const fetchWaiters: Array<{ id: number; resolve(): void; reject(err: Error): void }> = [];

async function acquireFetchSlot(): Promise<void> {
  if (activeFetches < MAX_CONCURRENT_FETCHES) {
    activeFetches += 1;
    return;
  }
  const id = waiterSeq++;
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      const idx = fetchWaiters.findIndex((w) => w.id === id);
      if (idx >= 0) fetchWaiters.splice(idx, 1);
      reject(new Error('Fetch slot acquisition timed out'));
    }, FETCH_SLOT_TIMEOUT_MS);
    fetchWaiters.push({
      id,
      resolve: () => { clearTimeout(timeout); resolve(); },
      reject,
    });
  });
  activeFetches += 1;
}

function releaseFetchSlot(): void {
  activeFetches -= 1;
  fetchWaiters.shift()?.resolve();
}

async function fetchUpstreamAsset(assetUrl: URL, headers: Record<string, string>): Promise<Response> {
  await acquireFetchSlot();
  try {
    let upstream = await fetch(assetUrl, { headers });
    for (let attempt = 1; attempt <= 2 && !upstream.ok && TRANSIENT_STATUSES.has(upstream.status); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
      upstream = await fetch(assetUrl, { headers });
    }
    return upstream;
  } finally {
    releaseFetchSlot();
  }
}

export async function proxyAsset(
  context: ViewerContext,
  accountId: string,
  rawUrl: string,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  const account = await context.db.getAccount(accountId);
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
    // Rewrite as msget (original file) — the thumbnail endpoint caps at 600px
    // even with imageType=origin when the high=/width= params stay small.
    assetUrl.pathname = assetUrl.pathname.replace('/msget_thumbnail', '/msget');
  }
  if (assetUrl.hostname === 'upload.api.weibo.com' && assetUrl.pathname.includes('/mss/msget')) {
    if (!assetUrl.searchParams.has('source')) assetUrl.searchParams.set('source', '209678993');
    if (!assetUrl.searchParams.has('imageType')) assetUrl.searchParams.set('imageType', 'origin');
    // Strip thumbnail size params that may have leaked from old data —
    // they clamp the response regardless of imageType=origin.
    assetUrl.searchParams.delete('high');
    assetUrl.searchParams.delete('width');
    assetUrl.searchParams.delete('size');
  }

  const upstream = await fetchUpstreamAsset(assetUrl, {
    cookie,
    referer: 'https://api.weibo.com/chat',
    origin: 'https://api.weibo.com',
    'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'sec-fetch-dest': 'image',
    'sec-fetch-mode': 'no-cors',
    'sec-fetch-site': 'same-site',
  });

  const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
  const isImage = contentType.startsWith('image/');
  const body = Buffer.from(await upstream.arrayBuffer());

  if (!upstream.ok) {
    const expired = /20345|does ?not exist/i.test(body.toString('utf8').slice(0, 300));
    return {
      status: expired ? 404 : upstream.status,
      headers: { 'content-type': contentType, 'cache-control': 'no-store' },
      body,
    };
  }

  if (cacheable && isImage) {
    context.assetCache.set(rawUrl, { contentType, data: body }).catch(() => undefined);
  }

  return {
    status: 200,
    headers: {
      'content-type': contentType,
      'cache-control': isImage ? 'private, max-age=3600' : 'no-store',
    },
    body,
  };
}
