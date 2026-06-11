import { createClient, type RedisClientType } from 'redis';
import type { ChatDatabase, CachedAsset } from '../../db.js';

const DB_TTL_MS = 7 * 24 * 60 * 60 * 1000;   // 7 days in PostgreSQL
const REDIS_TTL_S = 60 * 60;                   // 1 hour in Redis

// Strip expiry/signature query params from sinaimg.cn URLs so the same
// avatar image hits the same cache key even when the signed URL rotates.
function normalizeCacheKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname.endsWith('.sinaimg.cn')) {
      return `${parsed.protocol}//${parsed.hostname}${parsed.pathname}`;
    }
  } catch { /* ignore malformed URLs */ }
  return rawUrl;
}

export interface AssetCache {
  get(rawUrl: string): Promise<CachedAsset | undefined>;
  set(rawUrl: string, entry: Omit<CachedAsset, 'expiresAt'>): Promise<void>;
  evictExpired(): void;
  close(): Promise<void>;
}

export async function createAssetCache(db: ChatDatabase, redisUrl?: string): Promise<AssetCache> {
  let redis: RedisClientType | undefined;

  if (redisUrl) {
    const client = createClient({
      url: redisUrl,
      socket: { reconnectStrategy: (retries) => Math.min(1000 * retries, 5000) },
    }) as RedisClientType;
    client.on('error', (err) => {
      console.warn('[asset-cache] redis error:', err instanceof Error ? err.message : String(err));
    });
    try {
      await Promise.race([
        client.connect(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000)),
      ]);
      redis = client;
      console.log('[asset-cache] redis connected for asset caching');
    } catch (err) {
      console.warn('[asset-cache] redis unavailable, using database cache only:', err instanceof Error ? err.message : String(err));
      client.destroy();
    }
  }

  return {
    async get(rawUrl: string): Promise<CachedAsset | undefined> {
      const key = normalizeCacheKey(rawUrl);

      // L1: Redis
      if (redis?.isOpen) {
        try {
          const raw = await redis.get(`proxy_cache:${key}`);
          if (raw) {
            const parsed = JSON.parse(raw) as { ct: string; d: string };
            return {
              contentType: parsed.ct,
              data: Buffer.from(parsed.d, 'base64'),
              expiresAt: Date.now() + REDIS_TTL_S * 1000,
            };
          }
        } catch (err) {
          console.warn('[asset-cache] redis get error:', err instanceof Error ? err.message : String(err));
        }
      }

      // L2: PostgreSQL
      return db.getCachedAsset(key);
    },

    async set(rawUrl: string, entry: Omit<CachedAsset, 'expiresAt'>): Promise<void> {
      const key = normalizeCacheKey(rawUrl);
      const expiresAt = Date.now() + DB_TTL_MS;

      // L2: PostgreSQL (always)
      await db.setCachedAsset(key, { ...entry, expiresAt });

      // L1: Redis (best-effort)
      if (redis?.isOpen) {
        try {
          const payload = JSON.stringify({ ct: entry.contentType, d: entry.data.toString('base64') });
          await redis.set(`proxy_cache:${key}`, payload, { EX: REDIS_TTL_S });
        } catch (err) {
          console.warn('[asset-cache] redis set error:', err instanceof Error ? err.message : String(err));
        }
      }
    },

    evictExpired(): void {
      void db.evictExpiredCachedAssets().then((evicted) => {
        if (evicted > 0) console.log(`[asset-cache] evicted ${evicted} expired entries from PostgreSQL cache`);
      });
    },

    async close(): Promise<void> {
      if (redis?.isOpen) await redis.quit().catch(() => undefined);
    },
  };
}
