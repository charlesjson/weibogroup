import type { ViewerContext } from '../../context.js';
import { cookieHeaderFor, requiresWeiboCookie } from './cookies.js';

function isCacheableHost(assetUrl: URL): boolean {
  if (assetUrl.hostname.endsWith('.sinaimg.cn')) return true;
  if (assetUrl.hostname === 'upload.api.weibo.com' && assetUrl.pathname.includes('/mss/msget')) return true;
  return false;
}

function isAllowedAssetUrl(assetUrl: URL): boolean {
  return assetUrl.hostname === 'upload.api.weibo.com' || assetUrl.hostname.endsWith('.sinaimg.cn') || assetUrl.hostname.endsWith('.weibo.com');
}

const TRANSIENT_STATUSES = new Set([418, 429, 500, 502, 503, 504]);

// Bounded-concurrency gate for upstream fetches. A waiter holds the slot the
// moment it is handed over (see `releaseFetchSlot`), so the slot count never
// drifts even when a waiter times out concurrently with a release — the
// `settled` flag makes acquisition-by-timeout and acquisition-by-handover
// mutually exclusive.
const MAX_CONCURRENT_FETCHES = 3;
const FETCH_SLOT_TIMEOUT_MS = 15_000;

interface FetchWaiter {
  settled: boolean;
  timeout: ReturnType<typeof setTimeout>;
  resolve(): void;
  reject(err: Error): void;
}

let activeFetches = 0;
const fetchWaiters: FetchWaiter[] = [];

async function acquireFetchSlot(): Promise<void> {
  if (activeFetches < MAX_CONCURRENT_FETCHES) {
    activeFetches += 1;
    return;
  }
  await new Promise<void>((resolve, reject: (reason?: unknown) => void) => {
    const waiter: FetchWaiter = {
      settled: false,
      // Assigned synchronously below; the setTimeout callback only runs on a
      // later tick, so `waiter.timeout` is always defined by the time it fires.
      timeout: undefined as unknown as ReturnType<typeof setTimeout>,
      resolve,
      reject,
    };
    waiter.timeout = setTimeout(() => {
      if (waiter.settled) return;
      waiter.settled = true;
      const idx = fetchWaiters.indexOf(waiter);
      if (idx >= 0) fetchWaiters.splice(idx, 1);
      reject(new Error('Fetch slot acquisition timed out'));
    }, FETCH_SLOT_TIMEOUT_MS);
    fetchWaiters.push(waiter);
  });
  // On handover the slot is transferred from the releaser (activeFetches stays
  // constant), so we must NOT increment here.
}

function releaseFetchSlot(): void {
  // Hand the slot directly to the next live waiter; only decrement when nobody
  // is waiting. Skip any waiter already settled by its timeout.
  while (fetchWaiters.length > 0) {
    const next = fetchWaiters.shift()!;
    if (next.settled) continue;
    next.settled = true;
    clearTimeout(next.timeout);
    next.resolve();
    return;
  }
  activeFetches -= 1;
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

/**
 * Proxy a Weibo image/asset through the viewer, attaching the account's cookies
 * and serving from / populating the asset cache for cacheable hosts.
 */
export async function proxyAsset(
  context: ViewerContext,
  accountId: string,
  rawUrl: string,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  const account = await context.db.accounts.getAccount(accountId);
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
