import { createHash } from 'node:crypto';
import { createClient, type RedisClientType } from 'redis';

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export interface AuthRateLimiter {
  consume(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult>;
  reset(key: string): Promise<void>;
  close(): Promise<void>;
}

interface MemoryEntry {
  count: number;
  expiresAt: number;
}

export class MemoryAuthRateLimiter implements AuthRateLimiter {
  private readonly entries = new Map<string, MemoryEntry>();

  constructor(private readonly now: () => number = () => Date.now(), private readonly maxKeys = 10_000) {}

  async consume(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
    const now = this.now();
    const existing = this.entries.get(key);
    const entry = !existing || existing.expiresAt <= now
      ? { count: 0, expiresAt: now + windowSeconds * 1000 }
      : existing;
    entry.count += 1;
    this.entries.set(key, entry);
    if (this.entries.size > this.maxKeys) this.prune(now);
    return {
      allowed: entry.count <= limit,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.expiresAt - now) / 1000)),
    };
  }

  async reset(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async close(): Promise<void> {
    this.entries.clear();
  }

  private prune(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now || this.entries.size > this.maxKeys) this.entries.delete(key);
      if (this.entries.size <= this.maxKeys) break;
    }
  }
}

class RedisAuthRateLimiter implements AuthRateLimiter {
  constructor(private readonly client: RedisClientType) {}

  private redisKey(key: string): string {
    return `weibogroup:auth-limit:${createHash('sha256').update(key).digest('hex')}`;
  }

  async consume(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
    const redisKey = this.redisKey(key);
    const result = await this.client.multi()
      .incr(redisKey)
      .expire(redisKey, windowSeconds, 'NX')
      .ttl(redisKey)
      .exec();
    const count = Number(result[0] ?? 0);
    const ttl = Number(result[2] ?? windowSeconds);
    return {
      allowed: count <= limit,
      retryAfterSeconds: Math.max(1, ttl > 0 ? ttl : windowSeconds),
    };
  }

  async reset(key: string): Promise<void> {
    await this.client.del(this.redisKey(key));
  }

  async close(): Promise<void> {
    if (this.client.isOpen) await this.client.quit().catch(() => undefined);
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
      new Promise<never>((_, reject) => setTimeout(
        () => reject(new Error('auth rate limiter redis connection timed out')),
        connectTimeoutMs,
      )),
    ]);
    return new RedisAuthRateLimiter(client);
  } catch {
    client.destroy();
    return new MemoryAuthRateLimiter();
  }
}
