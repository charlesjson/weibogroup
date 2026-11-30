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
  private nextExpiry: number = Infinity;
  private readonly entries = new Map<string, MemoryEntry>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly maxKeys = 10_000,
  ) {}

  async consume(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
    const now: number = this.now();
    const existing: MemoryEntry | undefined = this.entries.get(key);
    if (!existing && this.entries.size >= this.maxKeys) {
      if (now >= this.nextExpiry) this.prune(now);
      if (this.entries.size >= this.maxKeys)
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((this.nextExpiry - now) / 1000)),
        };
    }
    const entry: MemoryEntry =
      !existing || existing.expiresAt <= now ? { count: 0, expiresAt: now + windowSeconds * 1000 } : existing;
    this.nextExpiry = Math.min(this.nextExpiry, entry.expiresAt);
    entry.count += 1;
    this.entries.set(key, entry);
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
    this.nextExpiry = Infinity;
  }

  private prune(now: number): void {
    this.nextExpiry = Infinity;
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
      else this.nextExpiry = Math.min(this.nextExpiry, entry.expiresAt);
    }
  }
}
