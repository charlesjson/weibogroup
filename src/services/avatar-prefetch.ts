import type { ChatDatabase } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { isWeiboAssetHost } from '../weibo/media-url.js';
import { createAssetCache, type AssetCache } from '../viewer/services/asset-cache.js';
import { AssetProxyError, proxyAsset } from '../viewer/services/weibo/asset-proxy.js';

export type AvatarPrefetchDatabase = Pick<ChatDatabase, 'accounts' | 'messages'>;

export interface AvatarPrefetchRequest {
  url: string;
  refresh?: boolean;
}

interface AvatarPrefetchItem extends AvatarPrefetchRequest {
  key: string;
  accountId: string;
}

interface AvatarPrefetchQueue {
  active: number;
  pending: AvatarPrefetchItem[];
  scheduled: Set<string>;
  assetCache?: Promise<AssetCache>;
}

const log = rootLogger.child({ module: 'avatar-prefetch' });
const AVATAR_PREFETCH_CONCURRENCY = 4;
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const queues = new WeakMap<AvatarPrefetchDatabase, AvatarPrefetchQueue>();

/** Stable per-account cache identity; Sina's rotating signatures don't version the image. */
export function avatarCacheIdentity(accountId: string, value: string): string | undefined {
  try {
    const url = new URL(value.startsWith('//') ? `https:${value}` : value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port)
      return undefined;
    if (!url.hostname.endsWith('.sinaimg.cn') && !url.hostname.endsWith('.weibo.com')) return undefined;
    if (!isWeiboAssetHost(url.hostname)) return undefined;
    const keyUrl = url.hostname.endsWith('.sinaimg.cn')
      ? `${url.protocol}//${url.hostname}${url.pathname}`
      : url.href;
    return `${accountId}:${keyUrl}`;
  } catch {
    return undefined;
  }
}

function normalizedRequest(
  accountId: string,
  request: string | AvatarPrefetchRequest,
): AvatarPrefetchItem | undefined {
  const url = typeof request === 'string' ? request : request.url;
  const key = avatarCacheIdentity(accountId, url);
  if (!key) return undefined;
  try {
    const parsed = new URL(url.startsWith('//') ? `https:${url}` : url);
    return {
      key,
      accountId,
      url: parsed.href,
      refresh: typeof request === 'string' ? false : request.refresh,
    };
  } catch {
    return undefined;
  }
}

export function scheduleAvatarPrefetch(
  db: AvatarPrefetchDatabase,
  accountId: string,
  requests: Array<string | undefined | AvatarPrefetchRequest>,
): void {
  const itemsByKey = new Map<string, AvatarPrefetchItem>();
  for (const request of requests) {
    if (!request) continue;
    const item = normalizedRequest(accountId, request);
    if (!item) continue;
    const existing = itemsByKey.get(item.key);
    if (existing) existing.refresh ||= Boolean(item.refresh);
    else itemsByKey.set(item.key, item);
  }
  if (itemsByKey.size === 0) return;

  let queue = queues.get(db);
  if (!queue) {
    queue = { active: 0, pending: [], scheduled: new Set() };
    queues.set(db, queue);
  }

  for (const item of itemsByKey.values()) {
    if (queue.scheduled.has(item.key)) continue;
    queue.scheduled.add(item.key);
    queue.pending.push(item);
  }
  pump(db, queue);
}

function pump(db: AvatarPrefetchDatabase, queue: AvatarPrefetchQueue): void {
  while (queue.active < AVATAR_PREFETCH_CONCURRENCY && queue.pending.length > 0) {
    const item = queue.pending.shift();
    if (!item) return;
    queue.active++;
    queue.assetCache ??= createAssetCache(db);
    void queue.assetCache
      .then((assetCache) =>
        proxyAsset({ db, assetCache }, item.accountId, item.url, {
          permanentCache: true,
          awaitCacheWrite: true,
          maxBytes: MAX_AVATAR_BYTES,
          refresh: item.refresh,
        }),
      )
      .then((result) => {
        if (result.status !== 200 || !result.headers['content-type']?.startsWith('image/')) {
          throw new Error('avatar response was not a complete image');
        }
      })
      .catch((error: unknown) => {
        log.warn(
          {
            accountId: item.accountId,
            failure:
              error instanceof AssetProxyError ? error.code : error instanceof Error ? error.name : 'unknown',
          },
          'avatar prefetch failed',
        );
      })
      .finally(() => {
        queue.scheduled.delete(item.key);
        queue.active--;
        pump(db, queue);
      });
  }
}
