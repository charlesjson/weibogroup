import type { WeiboApiErrorCode } from '../../weibo/api.js';
import type { WeiboGateway } from '../../weibo/gateway.js';

export type GovernorMode = 'observe' | 'enforce';
export type GovernorRequestClass = 'latest' | 'command' | 'job';
export type GovernorOutcome = 'ok' | 'auth' | 'rate-limit' | 'risk' | 'transient';
export type BreakerState = 'closed' | 'open' | 'half-open';
export type AccountSessionStatus = 'unknown' | 'active' | 'degraded' | 'needs-login';

export interface GovernorClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface AccountSessionGovernorOptions {
  mode?: GovernorMode;
  burst?: number;
  refillIntervalMs?: number;
  latestHeadroom?: number;
  cooldownBaseMs?: number;
  cooldownMaxMs?: number;
  jitterRatio?: number;
  clock?: GovernorClock;
  random?: () => number;
}

export interface GovernorSnapshot {
  sessionStatus: AccountSessionStatus;
  breakerState: BreakerState;
  requestsLastMin: number;
  counters: Record<GovernorRequestClass, Partial<Record<GovernorOutcome, number>>>;
}

const defaultClock: GovernorClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))),
};

function emptyCounters(): Record<GovernorRequestClass, Partial<Record<GovernorOutcome, number>>> {
  return {
    latest: {},
    command: {},
    job: {},
  };
}

function outcomeFromErrorCode(code: WeiboApiErrorCode | undefined): GovernorOutcome {
  if (code === 'auth') return 'auth';
  if (code === 'risk-control' || code === 'malformed') return 'risk';
  if (code === 'rate-limit') return 'rate-limit';
  return 'transient';
}

export class AccountSessionGovernor {
  private readonly mode: GovernorMode;
  private readonly capacity: number;
  private readonly refillIntervalMs: number;
  private readonly latestHeadroom: number;
  private readonly cooldownBaseMs: number;
  private readonly cooldownMaxMs: number;
  private readonly jitterRatio: number;
  private readonly clock: GovernorClock;
  private readonly random: () => number;
  private tokens: number;
  private lastRefillAt: number;
  private breaker: BreakerState = 'closed';
  private status: AccountSessionStatus = 'unknown';
  private cooldownUntil = 0;
  private breakerTrips = 0;
  private readonly requestTimes: number[] = [];
  private readonly counters = emptyCounters();

  constructor(options: AccountSessionGovernorOptions = {}) {
    this.mode = options.mode ?? 'observe';
    this.capacity = Math.max(1, options.burst ?? 3);
    this.refillIntervalMs = Math.max(1, options.refillIntervalMs ?? 2_000);
    this.latestHeadroom = Math.max(0, Math.min(options.latestHeadroom ?? 1, this.capacity - 1));
    this.cooldownBaseMs = Math.max(1, options.cooldownBaseMs ?? 30_000);
    this.cooldownMaxMs = Math.max(this.cooldownBaseMs, options.cooldownMaxMs ?? 5 * 60_000);
    this.jitterRatio = Math.max(0, options.jitterRatio ?? 0.2);
    this.clock = options.clock ?? defaultClock;
    this.random = options.random ?? Math.random;
    this.tokens = this.capacity;
    this.lastRefillAt = this.clock.now();
  }

  get sessionStatus(): AccountSessionStatus {
    return this.status;
  }

  get breakerState(): BreakerState {
    this.refreshBreaker();
    return this.breaker;
  }

  setSessionStatus(status: AccountSessionStatus): void {
    this.status = status;
    if (status === 'active') {
      this.breaker = 'closed';
      this.cooldownUntil = 0;
    }
  }

  async acquire(requestClass: GovernorRequestClass): Promise<{ waitedMs: number }> {
    const now = this.clock.now();
    this.requestTimes.push(now);
    this.pruneRequestTimes(now);
    if (this.mode === 'observe') return { waitedMs: 0 };

    let waitedMs = 0;
    for (;;) {
      this.refill();
      const delay = this.delayMs(requestClass);
      if (delay <= 0) break;
      const jittered = this.withJitter(delay);
      waitedMs += jittered;
      await this.clock.sleep(jittered);
    }
    this.tokens = Math.max(0, this.tokens - 1);
    return { waitedMs };
  }

  async execute<T>(requestClass: GovernorRequestClass, operation: () => Promise<T>): Promise<T> {
    await this.acquire(requestClass);
    try {
      const result = await operation();
      this.recordOutcome(requestClass, 'ok');
      return result;
    } catch (error) {
      this.recordError(requestClass, error);
      throw error;
    }
  }

  recordOutcome(requestClass: GovernorRequestClass, outcome: GovernorOutcome): void {
    this.counters[requestClass][outcome] = (this.counters[requestClass][outcome] ?? 0) + 1;
    if (outcome === 'ok') {
      this.breaker = 'closed';
      this.status = 'active';
      this.breakerTrips = 0;
      this.cooldownUntil = 0;
      return;
    }
    if (outcome === 'auth' || outcome === 'risk') {
      this.openBreaker();
      if (this.status !== 'needs-login') this.status = 'degraded';
    }
  }

  recordError(requestClass: GovernorRequestClass, error: unknown): void {
    const code = error instanceof Error ? (error as { code?: WeiboApiErrorCode }).code : undefined;
    this.recordOutcome(requestClass, outcomeFromErrorCode(code));
  }

  recordExternalRequests(count: number, requestClass: GovernorRequestClass = 'command'): void {
    const bounded = Math.max(0, Math.min(Math.floor(count), 1000));
    if (bounded <= 0) return;
    const now = this.clock.now();
    for (let i = 0; i < bounded; i++) this.requestTimes.push(now);
    this.pruneRequestTimes(now);
    this.counters[requestClass].ok = (this.counters[requestClass].ok ?? 0) + bounded;
    if (this.mode === 'enforce') {
      this.refill();
      this.tokens = Math.max(0, this.tokens - bounded);
    }
  }

  recordProbeResult(ok: boolean): AccountSessionStatus {
    if (ok) {
      this.breaker = 'half-open';
      this.status = 'degraded';
      this.cooldownUntil = 0;
      return this.status;
    }
    this.breaker = 'open';
    this.status = 'needs-login';
    this.cooldownUntil = this.clock.now() + this.cooldownMaxMs;
    return this.status;
  }

  shouldProbe(): boolean {
    return this.breaker === 'open' && this.status !== 'needs-login' && this.clock.now() >= this.cooldownUntil;
  }

  shouldPauseBackgroundWork(): boolean {
    if (this.status === 'needs-login') return true;
    if (this.mode !== 'enforce') return false;
    this.refreshBreaker();
    return this.breaker === 'open';
  }

  snapshot(): GovernorSnapshot {
    const now = this.clock.now();
    this.pruneRequestTimes(now);
    return {
      sessionStatus: this.status,
      breakerState: this.breakerState,
      requestsLastMin: this.requestTimes.length,
      counters: {
        latest: { ...this.counters.latest },
        command: { ...this.counters.command },
        job: { ...this.counters.job },
      },
    };
  }

  private openBreaker(): void {
    this.breaker = 'open';
    const exponent = Math.min(this.breakerTrips, 8);
    const cooldown = Math.min(this.cooldownBaseMs * (2 ** exponent), this.cooldownMaxMs);
    this.breakerTrips += 1;
    this.cooldownUntil = this.clock.now() + cooldown;
  }

  private refreshBreaker(): void {
    if (this.breaker === 'open' && this.status !== 'needs-login' && this.clock.now() >= this.cooldownUntil) {
      this.breaker = 'half-open';
    }
  }

  private refill(): void {
    const now = this.clock.now();
    const elapsed = Math.max(0, now - this.lastRefillAt);
    if (elapsed <= 0) return;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed / this.refillIntervalMs);
    this.lastRefillAt = now;
  }

  private delayMs(requestClass: GovernorRequestClass): number {
    this.refreshBreaker();
    if (this.breaker === 'open') return Math.max(0, this.cooldownUntil - this.clock.now());
    const floor = requestClass === 'latest' ? 0 : this.latestHeadroom;
    const required = floor + 1;
    if (this.tokens >= required) return 0;
    return Math.ceil((required - this.tokens) * this.refillIntervalMs);
  }

  private withJitter(ms: number): number {
    if (this.jitterRatio <= 0) return ms;
    const factor = 1 + ((this.random() * 2) - 1) * this.jitterRatio;
    return Math.max(1, Math.round(ms * factor));
  }

  private pruneRequestTimes(now: number): void {
    const cutoff = now - 60_000;
    while (this.requestTimes.length && this.requestTimes[0] < cutoff) this.requestTimes.shift();
  }
}

export function withGovernor(
  gateway: WeiboGateway,
  governor: AccountSessionGovernor,
  requestClass: GovernorRequestClass,
): WeiboGateway {
  return {
    async queryMessages(groupId, maxMid, count) {
      return governor.execute(requestClass, () => gateway.queryMessages(groupId, maxMid, count));
    },
  };
}
