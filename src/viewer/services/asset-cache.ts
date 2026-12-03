import { closeRedis } from '../../utils/close-redis.js';
import { createClient, type RedisClientType } from 'redis';
import type { ChatDatabase } from '../../db/index.js';
import type { CachedAsset } from '../../db/types.js';
import { rootLogger } from '../../logger.js';
import type { Logger } from 'pino';

const log: Logger<never, boolean> = rootLogger.child({ module: 'asset-cache' });

const DB_TTL_MS: number = 7 * 24 * 60 * 60 * 1000; // 7 days in PostgreSQL
const REDIS_TTL_S: number = 60 * 60; // 1 hour in Redis

// Strip expiry/signature query params from sinaimg.cn URLs so the same
// avatar image hits the same cache key even when the signed URL rotates.
function normalizeCacheKey(rawUrl: string, namespace: string): string {
  try {
    const parsed: URL = new URL(rawUrl);
    if (parsed.hostname.endsWith('.sinaimg.cn')) {
      return `${namespace}:${parsed.protocol}//${parsed.hostname}${parsed.pathname}`;
    }
  } catch {
    /* ignore malformed URLs */
  }
  return `${namespace}:${rawUrl}`;
}

export interface AssetCache {
  get(rawUrl: string, namespace: string): Promise<CachedAsset | undefined>;
  set(
    rawUrl: string,
    namespace: string,
    entry: Omit<CachedAsset, 'expiresAt'>,
    options?: { permanent?: boolean },
  ): Promise<void>;
  evictExpired(): void;
  close(): Promise<void>;
}

export async function createAssetCache(
  db: Pick<ChatDatabase, 'messages'>,
  redisUrl?: string,
  connectTimeoutMs = 2000,
): Promise<AssetCache> {
  let redis: RedisClientType | undefined;

  if (redisUrl) {
    const client = createClient({
      url: redisUrl,
      socket: { reconnectStrategy: (retries) => Math.min(1000 * retries, 5000) },
    }) as RedisClientType;
    client.on('error', (err: unknown) => {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, 'redis error');
    });
    try {
      await Promise.race([
        client.connect(),
        new Promise<void>((_, reject: (reason?: unknown) => void) =>
          setTimeout(() => reject(new Error('timeout')), connectTimeoutMs),
        ),
      ]);
      redis = client;
      log.info('redis connected for asset caching');
    } catch (err: unknown) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'redis unavailable, using database cache only',
      );
      client.destroy();
    }
  }

  return {
    async get(rawUrl: string, namespace: string): Promise<CachedAsset | undefined> {
      const key: string = normalizeCacheKey(rawUrl, namespace);

      // L1: Redis
      if (redis?.isOpen) {
        try {
          const raw: string | null = await redis.get(`proxy_cache:${key}`);
          if (raw) {
            const parsed = JSON.parse(raw) as { ct: string; d: string; p?: boolean };
            return {
              contentType: parsed.ct,
              data: Buffer.from(parsed.d, 'base64'),
              expiresAt: parsed.p ? null : Date.now() + REDIS_TTL_S * 1000,
            };
          }
        } catch (err: unknown) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'redis get error');
        }
      }

      // L2: PostgreSQL
      return db.messages.getCachedAsset(key);
    },

    async set(
      rawUrl: string,
      namespace: string,
      entry: Omit<CachedAsset, 'expiresAt'>,
      options: { permanent?: boolean } = {},
    ): Promise<void> {
      const key: string = normalizeCacheKey(rawUrl, namespace);
      const existing: CachedAsset | undefined = options.permanent
        ? undefined
        : await db.messages.getCachedAsset(key);
      const permanent: boolean = options.permanent || existing?.expiresAt === null;
      const expiresAt: number | null = permanent ? null : Date.now() + DB_TTL_MS;

      // L2: PostgreSQL (always)
      await db.messages.setCachedAsset(key, { ...entry, expiresAt });

      // L1: Redis (best-effort)
      if (redis?.isOpen) {
        try {
          const payload: string = JSON.stringify({
            ct: entry.contentType,
            d: entry.data.toString('base64'),
            p: permanent,
          });
          await redis.set(`proxy_cache:${key}`, payload, { EX: REDIS_TTL_S });
        } catch (err: unknown) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'redis set error');
        }
      }
    },

    evictExpired(): void {
      void db.messages
        .evictExpiredCachedAssets()
        .then((evicted) => {
          if (evicted > 0) log.info({ evicted }, 'evicted expired entries from PostgreSQL cache');
        })
        .catch((error: unknown) => {
          log.warn(
            { errorType: error instanceof Error ? error.name : typeof error },
            'asset cache eviction failed',
          );
        });
    },

    async close(): Promise<void> {
      await closeRedis(redis);
    },
  };
}
