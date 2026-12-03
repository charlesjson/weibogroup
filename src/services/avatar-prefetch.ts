import { collectorMedia, type AssetReader } from '../weibo/go-session.js';
import type { ChatDatabase } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { isWeiboAssetHost } from '../weibo/media-url.js';
import { createAssetCache, type AssetCache } from '../viewer/services/asset-cache.js';
import { AssetProxyError, proxyAsset } from '../viewer/services/weibo/asset-proxy.js';
import type { Logger } from 'pino';

export type AvatarPrefetchDatabase = Pick<ChatDatabase, 'accounts' | 'messages'>;

export interface AvatarPrefetchRequest {
  url: string;
  refresh?: boolean;
}

interface AvatarPrefetchItem extends AvatarPrefetchRequest {
  readAsset?: AssetReader;
  key: string;
  accountId: string;
}

interface AvatarPrefetchQueue {
  active: number;
  stopped: boolean;
  droppedTotal: number;
  pending: Map<string, AvatarPrefetchItem>;
  inFlight: Set<string>;
  assetCache?: Promise<AssetCache>;
}

const log: Logger<never, boolean> = rootLogger.child({ module: 'avatar-prefetch' });
const AVATAR_PREFETCH_CONCURRENCY = 4 satisfies number;
const MAX_AVATAR_BYTES: number = 5 * 1024 * 1024;
const MAX_PENDING_AVATARS: number = Math.max(100, Number(process.env.AVATAR_PREFETCH_MAX_PENDING || 2000));
const queues = new WeakMap<AvatarPrefetchDatabase, AvatarPrefetchQueue>();

/** Stable per-account cache identity; Sina's rotating signatures don't version the image. */
export function avatarCacheIdentity(accountId: string, value: string): string | undefined {
  try {
    const url: URL = new URL(value.startsWith('//') ? `https:${value}` : value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port)
      return undefined;
    if (!url.hostname.endsWith('.sinaimg.cn') && !url.hostname.endsWith('.weibo.com')) return undefined;
    if (!isWeiboAssetHost(url.hostname)) return undefined;
    const keyUrl: string = url.hostname.endsWith('.sinaimg.cn')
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
  const url: string = typeof request === 'string' ? request : request.url;
  const key: string | undefined = avatarCacheIdentity(accountId, url);
  if (!key) return undefined;
  try {
    const parsed: URL = new URL(url.startsWith('//') ? `https:${url}` : url);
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
    const item: AvatarPrefetchItem | undefined = normalizedRequest(accountId, request);
    if (!item) continue;
    item.readAsset = collectorMedia(db, accountId);
    const existing: AvatarPrefetchItem | undefined = itemsByKey.get(item.key);
    if (existing) existing.refresh ||= Boolean(item.refresh);
    else itemsByKey.set(item.key, item);
  }
  if (itemsByKey.size === 0) return;

  let queue: AvatarPrefetchQueue | undefined = queues.get(db);
  if (!queue) {
    queue = { active: 0, stopped: false, droppedTotal: 0, pending: new Map(), inFlight: new Set() };
    queues.set(db, queue);
  }
  if (queue.stopped) return;

  for (const item of itemsByKey.values()) {
    if (queue.inFlight.has(item.key)) continue;
    const existing: AvatarPrefetchItem | undefined = queue.pending.get(item.key);
    if (existing) {
      existing.refresh ||= Boolean(item.refresh);
      continue;
    }
    if (queue.pending.size >= MAX_PENDING_AVATARS) {
      const oldestKey: string | undefined = queue.pending.keys().next().value;
      if (oldestKey !== undefined) queue.pending.delete(oldestKey);
      queue.droppedTotal += 1;
      if (queue.droppedTotal === 1 || queue.droppedTotal % 200 === 0) {
        log.warn(
          { dropped: queue.droppedTotal, cap: MAX_PENDING_AVATARS },
          'avatar prefetch queue over capacity; dropping oldest entries',
        );
      }
    }
    queue.pending.set(item.key, item);
  }
  pump(db, queue);
}

/** Stop accepting new avatar prefetches and wait up to `maxWaitMs` for in-flight fetches to settle. */
export async function drainAvatarPrefetch(db: AvatarPrefetchDatabase, maxWaitMs = 5_000): Promise<void> {
  const queue: AvatarPrefetchQueue | undefined = queues.get(db);
  if (!queue) return;
  queue.stopped = true;
  queue.pending.clear();
  const deadline: number = Date.now() + Math.max(0, maxWaitMs);
  while (queue.active > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function pump(db: AvatarPrefetchDatabase, queue: AvatarPrefetchQueue): void {
  while (!queue.stopped && queue.active < AVATAR_PREFETCH_CONCURRENCY && queue.pending.size > 0) {
    const first: IteratorResult<[string, AvatarPrefetchItem], undefined> = queue.pending.entries().next();
    if (first.done) return;
    const [key, item]: [string, AvatarPrefetchItem] = first.value;
    queue.pending.delete(key);
    queue.inFlight.add(key);
    queue.active++;
    queue.assetCache ??= createAssetCache(db);
    void queue.assetCache
      .then((assetCache) =>
        proxyAsset({ db, assetCache }, item.accountId, item.url, {
          readAsset: item.readAsset,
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
        if (!queue.stopped) {
          log.warn(
            {
              accountId: item.accountId,
              failure:
                error instanceof AssetProxyError
                  ? error.code
                  : error instanceof Error
                    ? error.name
                    : 'unknown',
            },
            'avatar prefetch failed',
          );
        }
      })
      .finally(() => {
        queue.inFlight.delete(key);
        queue.active--;
        pump(db, queue);
      });
  }
}
