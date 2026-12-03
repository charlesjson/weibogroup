import { closeRedis } from '../utils/close-redis.js';
import { createHash } from 'node:crypto';
import { createClient, type RedisClientType } from 'redis';

import { MemoryAuthRateLimiter, type AuthRateLimiter, type RateLimitResult } from './rate-limiter-core.js';
import type { ReplyUnion } from '@redis/client/dist/lib/RESP/types.js';
export type { AuthRateLimiter, RateLimitResult } from './rate-limiter-core.js';

class RedisAuthRateLimiter implements AuthRateLimiter {
  constructor(private readonly client: RedisClientType) {}

  private redisKey(key: string): string {
    return `weibogroup:auth-limit:${createHash('sha256').update(key).digest('hex')}`;
  }

  async consume(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
    const redisKey: string = this.redisKey(key);
    const result: ReplyUnion[] = await this.client
      .multi()
      .incr(redisKey)
      .expire(redisKey, windowSeconds, 'NX')
      .ttl(redisKey)
      .exec();
    const count: number = Number(result[0] ?? 0);
    const ttl: number = Number(result[2] ?? windowSeconds);
    return {
      allowed: count <= limit,
      retryAfterSeconds: Math.max(1, ttl > 0 ? ttl : windowSeconds),
    };
  }

  async reset(key: string): Promise<void> {
    await this.client.del(this.redisKey(key));
  }

  async close(): Promise<void> {
    await closeRedis(this.client);
  }
}

export async function createAuthRateLimiter(
  redisUrl: string | undefined,
  connectTimeoutMs = 2000,
): Promise<AuthRateLimiter> {
  if (!redisUrl) return new MemoryAuthRateLimiter();
  const client: RedisClientType = createClient({ url: redisUrl });
  // The viewer deliberately falls back to an in-process limiter when Redis is
  // unavailable. A handler is still required so a late socket error cannot
  // become an unhandled EventEmitter error.
  client.on('error', () => undefined);
  try {
    await Promise.race([
      client.connect(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('auth rate limiter redis connection timed out')), connectTimeoutMs),
      ),
    ]);
    return new RedisAuthRateLimiter(client);
  } catch {
    client.destroy();
    return new MemoryAuthRateLimiter();
  }
}
