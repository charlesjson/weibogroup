import { performance } from 'node:perf_hooks';
import type { WeiboApiErrorCode } from '../../weibo/api.js';
import type { WeiboGateway } from '../../weibo/gateway.js';

export type GovernorMode = 'observe' | 'enforce';
export type GovernorRequestClass = 'latest' | 'command' | 'job';
export type GovernorOutcome = 'ok' | 'auth' | 'rate-limit' | 'risk' | 'transient';
export type BreakerState = 'closed' | 'open' | 'half-open';
export type AccountSessionStatus = 'unknown' | 'active' | 'degraded' | 'needs-login';
/** Opaque lease for one malformed-probe browser recovery attempt. */
export type SessionRecoveryToken = symbol;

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
  shouldStop?: () => boolean;
  onEvent?: (event: string, fields: Record<string, unknown>) => void;
}

export interface GovernorSnapshot {
  sessionStatus: AccountSessionStatus;
  breakerState: BreakerState;
  requestsLastMin: number;
  counters: Record<GovernorRequestClass, Partial<Record<GovernorOutcome, number>>>;
  metrics: GovernorActivityMetrics;
}

export interface GovernorActivityMetrics {
  pagesPersisted: number;
  messagesSaved: number;
  breakerTrips: number;
  commandsFinished: number;
  commandLatencyMsTotal: number;
}

export class GovernorPausedError extends Error {
  constructor(
    readonly sessionStatus: AccountSessionStatus,
    readonly breakerState: BreakerState,
  ) {
    super(`Weibo acquisition paused: session=${sessionStatus}, breaker=${breakerState}`);
    this.name = 'GovernorPausedError';
  }
}

export class GovernorAbortedError extends Error {
  constructor(message = 'Weibo acquisition aborted') {
    super(message);
    this.name = 'GovernorAbortedError';
  }
}

// All governor state is in-memory and compared only against itself, so it must
// ride a monotonic clock: an NTP step of the wall clock (2026-07-15: −8h at
// boot) once froze Date.now()-anchored token refill for the whole step width,
// wedging every account worker inside acquire().
const defaultClock: GovernorClock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))),
};

function emptyCounters(): Record<GovernorRequestClass, Partial<Record<GovernorOutcome, number>>> {
  return {
    latest: {},
    command: {},
    job: {},
  };
}

function outcomeFromErrorCode(
  code: WeiboApiErrorCode | undefined,
  malformedIsTransient = false,
): GovernorOutcome {
  if (code === 'auth') return 'auth';
  if (code === 'risk-control') return 'risk';
  // An unclassifiable `malformed` is risk-class on session-bearing paths
  // (design §15 fail-safe). Best-effort enrichment (profile/fid scraping over
  // third-party users) opts out via malformedIsTransient: a bad profile body
  // says nothing about the account's IM session, and must not open the breaker.
  if (code === 'malformed') return malformedIsTransient ? 'transient' : 'risk';
  if (code === 'rate-limit') return 'rate-limit';
  return 'transient';
}

function probeOutcomeFromErrorCode(code: WeiboApiErrorCode | undefined): GovernorOutcome {
  if (code === 'auth') return 'auth';
  if (code === 'risk-control') return 'risk';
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
  private readonly isDefaultClock: boolean;
  private readonly random: () => number;
  private readonly shouldStop?: () => boolean;
  private readonly onEvent?: (event: string, fields: Record<string, unknown>) => void;
  private tokens: number;
  private lastRefillAt: number;
  private breaker: BreakerState = 'closed';
  private status: AccountSessionStatus = 'unknown';
  private cooldownUntil: number = 0;
  private degradedUntil: number = 0;
  private rateLimitUntil: number = 0;
  private breakerTrips: number = 0;
  private recoveryToken: SessionRecoveryToken | undefined;
  private readonly requestTimes: number[] = [];
  private readonly outcomeEvents: Array<{
    at: number;
    requestClass: GovernorRequestClass;
    outcome: GovernorOutcome;
    count: number;
  }> = [];
  private readonly activityEvents: Array<{
    at: number;
    pagesPersisted: number;
    messagesSaved: number;
    breakerTrips: number;
    commandsFinished: number;
    commandLatencyMsTotal: number;
  }> = [];

  constructor(options: AccountSessionGovernorOptions = {}) {
    this.mode = options.mode ?? 'observe';
    this.capacity = Math.max(1, options.burst ?? 3);
    this.refillIntervalMs = Math.max(1, options.refillIntervalMs ?? 2_000);
    this.latestHeadroom = Math.max(0, Math.min(options.latestHeadroom ?? 1, this.capacity - 1));
    this.cooldownBaseMs = Math.max(1, options.cooldownBaseMs ?? 30_000);
    this.cooldownMaxMs = Math.max(this.cooldownBaseMs, options.cooldownMaxMs ?? 5 * 60_000);
    this.jitterRatio = Math.max(0, options.jitterRatio ?? 0.2);
    this.clock = options.clock ?? defaultClock;
    this.isDefaultClock = options.clock === undefined;
    this.random = options.random ?? Math.random;
    this.shouldStop = options.shouldStop;
    this.onEvent = options.onEvent;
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
    this.setStatus(status);
    if (status === 'active' || status === 'needs-login') this.invalidateSessionRecovery();
    if (status === 'active') {
      this.breaker = 'closed';
      this.cooldownUntil = 0;
      this.degradedUntil = 0;
      this.breakerTrips = 0;
    }
  }

  /**
   * Reserve the session while a browser refresh and profile validation are in
   * flight.  This transition does not count as another breaker trip; a failed
   * refresh calls `recordProbeRecoveryFailure` to apply the normal backoff.
   */
  beginSessionRecovery(): SessionRecoveryToken | undefined {
    // Runtime browser recovery is deliberately an enforce-mode operation. In
    // observe mode the governor is telemetry-only, so navigating here would
    // create an ungoverned side effect.
    if (this.mode !== 'enforce') return undefined;
    this.refreshBreaker();
    if (this.status !== 'degraded' || this.breaker !== 'half-open') return undefined;

    const token: ReturnType<typeof Symbol> = Symbol('session-recovery');
    this.recoveryToken = token;
    this.breaker = 'open';
    // Pause acquisition while the browser refresh and profile validation run.
    // This is a temporary guard, not another breaker trip; a failed attempt
    // replaces it with the normal exponential cooldown below.
    this.cooldownUntil = this.clock.now() + this.cooldownBaseMs;
    this.degradedUntil = 0;
    return token;
  }

  /**
   * Mark a session as usable only after an independent browser refresh and
   * profile probe have both succeeded.  Keep this as an explicit operation so
   * callers do not accidentally clear a degraded/open session before the
   * refreshed cookies have been validated.
   */
  recoverSession(token: SessionRecoveryToken): boolean {
    if (
      this.mode !== 'enforce' ||
      this.recoveryToken !== token ||
      this.status !== 'degraded' ||
      this.breaker !== 'open'
    )
      return false;

    this.recoveryToken = undefined;
    this.setSessionStatus('active');
    return true;
  }

  /**
   * A refresh attempt following an inconclusive probe failed.  Re-open the
   * breaker so the next attempt waits for the normal exponential cooldown;
   * otherwise a half-open malformed probe would be retried on every
   * maintenance tick and could continuously navigate the browser.
   */
  recordProbeRecoveryFailure(token: SessionRecoveryToken): AccountSessionStatus {
    // A stale refresh must not overwrite a concurrent auth/risk outcome or
    // apply a second exponential trip.
    if (token !== this.recoveryToken) return this.status;
    if (this.status === 'needs-login' || this.breaker !== 'open') return this.status;
    this.recoveryToken = undefined;
    this.setStatus('degraded');
    this.openBreaker();
    return this.status;
  }

  async acquire(
    requestClass: GovernorRequestClass,
    options: { abortOnPause?: boolean; allowWhenNeedsLogin?: boolean; shouldStop?: () => boolean } = {},
  ): Promise<{ waitedMs: number }> {
    const stopCheck: (() => boolean) | undefined = options.shouldStop ?? this.shouldStop;
    const abortOnPause: boolean = options.abortOnPause ?? false;
    const allowWhenNeedsLogin: boolean = options.allowWhenNeedsLogin ?? false;
    if (stopCheck?.()) throw new GovernorAbortedError();
    const now: number = this.clock.now();
    this.requestTimes.push(now);
    this.pruneRequestTimes(now);
    if (this.mode === 'observe') return { waitedMs: 0 };

    let waitedMs: number = 0;
    for (;;) {
      if (stopCheck?.()) throw new GovernorAbortedError();
      if (abortOnPause && this.shouldPauseBackgroundWork()) {
        throw new GovernorPausedError(this.status, this.breaker);
      }
      this.refill();
      const delay: number = this.delayMs(requestClass, allowWhenNeedsLogin);
      if (delay <= 0) break;
      const jittered: number = this.withJitter(delay);
      const slept: number = await this.sleepInterruptible(jittered, stopCheck, abortOnPause);
      waitedMs += slept;
    }
    this.tokens = Math.max(0, this.tokens - 1);
    return { waitedMs };
  }

  private async sleepInterruptible(
    ms: number,
    stopCheck: (() => boolean) | undefined,
    abortOnPause: boolean,
  ): Promise<number> {
    if (!this.isDefaultClock || (!stopCheck && !abortOnPause)) {
      await this.clock.sleep(ms);
      return ms;
    }
    const started: number = this.clock.now();
    const target: number = started + Math.max(0, ms);
    const pollMs = 250 satisfies number;
    while (this.clock.now() < target) {
      if (stopCheck?.()) throw new GovernorAbortedError();
      if (abortOnPause && this.shouldPauseBackgroundWork()) {
        throw new GovernorPausedError(this.status, this.breaker);
      }
      const remaining: number = target - this.clock.now();
      if (remaining <= 0) break;
      await this.clock.sleep(Math.min(pollMs, remaining));
    }
    return Math.max(0, Math.round(this.clock.now() - started));
  }

  async execute<T>(
    requestClass: GovernorRequestClass,
    operation: () => Promise<T>,
    options: {
      malformedIsTransient?: boolean;
      onTiming?: (timing: { governorWaitMs: number; upstreamMs: number }) => void;
    } = {},
  ): Promise<T> {
    if (this.shouldPauseBackgroundWork()) {
      throw new GovernorPausedError(this.status, this.breaker);
    }
    const started: number = this.clock.now();
    await this.acquire(requestClass, { abortOnPause: true });
    const acquired: number = this.clock.now();
    try {
      const result: Awaited<T> = await operation();
      this.recordOutcome(requestClass, 'ok');
      return result;
    } catch (error: unknown) {
      this.recordError(requestClass, error, options.malformedIsTransient);
      throw error;
    } finally {
      options.onTiming?.({
        governorWaitMs: Math.max(0, acquired - started),
        upstreamMs: Math.max(0, this.clock.now() - acquired),
      });
    }
  }

  async executeProbe<T>(operation: () => Promise<T>): Promise<T> {
    await this.acquire('job', { abortOnPause: false, allowWhenNeedsLogin: true });
    try {
      const result: Awaited<T> = await operation();
      this.incrementOutcome('job', 'ok');
      this.recordProbeSuccess();
      return result;
    } catch (error: unknown) {
      const code: WeiboApiErrorCode | undefined =
        error instanceof Error ? (error as { code?: WeiboApiErrorCode }).code : undefined;
      const outcome: GovernorOutcome = probeOutcomeFromErrorCode(code);
      this.incrementOutcome('job', outcome);
      this.recordProbeFailure(code, outcome);
      throw error;
    }
  }

  recordOutcome(requestClass: GovernorRequestClass, outcome: GovernorOutcome): void {
    this.incrementOutcome(requestClass, outcome);
    if (outcome === 'ok') {
      if (this.breaker === 'closed' && this.status !== 'needs-login' && this.status !== 'degraded') {
        this.setStatus('active');
        this.breakerTrips = 0;
      }
      return;
    }
    if (outcome === 'rate-limit') {
      this.rateLimitUntil = Math.max(this.rateLimitUntil, this.clock.now() + this.cooldownBaseMs);
      return;
    }
    if (outcome === 'auth' || outcome === 'risk') {
      this.invalidateSessionRecovery();
      if (this.status !== 'needs-login') this.setStatus('degraded');
      this.openBreaker();
    }
  }

  recordError(requestClass: GovernorRequestClass, error: unknown, malformedIsTransient = false): void {
    const code: WeiboApiErrorCode | undefined =
      error instanceof Error ? (error as { code?: WeiboApiErrorCode }).code : undefined;
    this.recordOutcome(requestClass, outcomeFromErrorCode(code, malformedIsTransient));
  }

  recordExternalRequests(count: number, requestClass: GovernorRequestClass = 'command'): void {
    const bounded: number = Math.max(0, Math.min(Math.floor(count), 1000));
    if (bounded <= 0) return;
    const now: number = this.clock.now();
    for (let i: number = 0; i < bounded; i++) this.requestTimes.push(now);
    this.pruneRequestTimes(now);
    this.incrementOutcome(requestClass, 'ok', bounded);
    if (this.mode === 'enforce') {
      this.refill();
      this.tokens = Math.max(0, this.tokens - bounded);
    }
  }

  recordPagePersisted(messagesSaved: number): void {
    this.activityEvents.push({
      at: this.clock.now(),
      pagesPersisted: 1,
      messagesSaved: Math.max(0, Math.floor(messagesSaved)),
      breakerTrips: 0,
      commandsFinished: 0,
      commandLatencyMsTotal: 0,
    });
    this.pruneHourlyEvents(this.clock.now());
  }

  recordCommandFinished(latencyMs: number): void {
    this.activityEvents.push({
      at: this.clock.now(),
      pagesPersisted: 0,
      messagesSaved: 0,
      breakerTrips: 0,
      commandsFinished: 1,
      commandLatencyMsTotal: Math.max(0, Math.floor(latencyMs)),
    });
    this.pruneHourlyEvents(this.clock.now());
  }

  recordProbeSuccess(): AccountSessionStatus {
    this.invalidateSessionRecovery();
    this.breaker = 'half-open';
    this.setStatus('degraded');
    this.degradedUntil = this.clock.now() + this.cooldownBaseMs;
    this.cooldownUntil = 0;
    this.emitEvent('governor.probe_result', {
      ok: true,
      sessionStatus: this.status,
      breakerState: this.breaker,
    });
    return this.status;
  }

  recordConfirmedAuthFailure(): AccountSessionStatus {
    this.invalidateSessionRecovery();
    this.breaker = 'open';
    this.setStatus('needs-login');
    this.cooldownUntil = this.clock.now() + this.cooldownMaxMs;
    this.emitEvent('governor.probe_result', {
      ok: false,
      sessionStatus: this.status,
      breakerState: this.breaker,
    });
    return this.status;
  }

  shouldProbe(): boolean {
    return this.breaker === 'open' && this.clock.now() >= this.cooldownUntil;
  }

  shouldPauseBackgroundWork(): boolean {
    if (this.mode === 'observe') return false;
    if (this.status === 'needs-login') return true;
    this.refreshBreaker();
    return this.breaker === 'open';
  }

  remainingCooldownMs(): number {
    return Math.max(0, this.cooldownUntil - this.clock.now());
  }

  sessionFailureDelayMs(legacyFallbackMs: number): number {
    if (this.mode === 'observe') return Math.max(0, legacyFallbackMs);
    return this.remainingCooldownMs();
  }

  queuePacingMultiplier(): number {
    this.refreshBreaker();
    return this.status === 'degraded' && this.clock.now() < this.degradedUntil ? 2 : 1;
  }

  snapshot(): GovernorSnapshot {
    const now: number = this.clock.now();
    this.pruneRequestTimes(now);
    this.pruneHourlyEvents(now);
    const counters: Record<GovernorRequestClass, Partial<Record<GovernorOutcome, number>>> = emptyCounters();
    for (const event of this.outcomeEvents) {
      counters[event.requestClass][event.outcome] =
        (counters[event.requestClass][event.outcome] ?? 0) + event.count;
    }
    const metrics: GovernorActivityMetrics = {
      pagesPersisted: 0,
      messagesSaved: 0,
      breakerTrips: 0,
      commandsFinished: 0,
      commandLatencyMsTotal: 0,
    };
    for (const event of this.activityEvents) {
      metrics.pagesPersisted += event.pagesPersisted;
      metrics.messagesSaved += event.messagesSaved;
      metrics.breakerTrips += event.breakerTrips;
      metrics.commandsFinished += event.commandsFinished;
      metrics.commandLatencyMsTotal += event.commandLatencyMsTotal;
    }
    return {
      sessionStatus: this.status,
      breakerState: this.breakerState,
      requestsLastMin: this.requestTimes.length,
      counters,
      metrics,
    };
  }

  private openBreaker(): void {
    this.breaker = 'open';
    const exponent: number = Math.min(this.breakerTrips, 8);
    const cooldown: number = Math.min(this.cooldownBaseMs * 2 ** exponent, this.cooldownMaxMs);
    this.breakerTrips += 1;
    this.activityEvents.push({
      at: this.clock.now(),
      pagesPersisted: 0,
      messagesSaved: 0,
      breakerTrips: 1,
      commandsFinished: 0,
      commandLatencyMsTotal: 0,
    });
    this.cooldownUntil = this.clock.now() + cooldown;
    this.emitEvent('governor.breaker_open', {
      cooldownMs: cooldown,
      breakerTrips: this.breakerTrips,
      sessionStatus: this.status,
    });
  }

  private recordProbeFailure(
    code: WeiboApiErrorCode | undefined,
    outcome: GovernorOutcome,
  ): AccountSessionStatus {
    // Only an explicit authentication response proves that credentials are no
    // longer usable. Empty/malformed bodies, timeouts and generic HTTP errors
    // make the probe inconclusive; allow cautious acquisition to resume so a
    // healthy messages endpoint can recover the account without a process
    // restart. A prior confirmed auth failure remains latched until a probe
    // actually succeeds.
    if (code === 'auth') return this.recordConfirmedAuthFailure();
    if (this.status === 'needs-login') {
      this.breaker = 'open';
      this.cooldownUntil = this.clock.now() + this.cooldownMaxMs;
    } else if (code === 'risk-control') {
      this.invalidateSessionRecovery();
      this.setStatus('degraded');
      this.openBreaker();
    } else {
      if (outcome === 'rate-limit') {
        this.rateLimitUntil = Math.max(this.rateLimitUntil, this.clock.now() + this.cooldownBaseMs);
      }
      this.breaker = 'half-open';
      this.setStatus('degraded');
      this.degradedUntil = this.clock.now() + this.cooldownBaseMs;
      this.cooldownUntil = 0;
    }
    this.emitEvent('governor.probe_result', {
      ok: false,
      conclusive: false,
      failureCode: code ?? 'unknown',
      sessionStatus: this.status,
      breakerState: this.breaker,
    });
    return this.status;
  }

  private refreshBreaker(): void {
    if (
      this.breaker === 'half-open' &&
      this.status === 'degraded' &&
      this.degradedUntil > 0 &&
      this.clock.now() >= this.degradedUntil
    ) {
      this.breaker = 'closed';
      this.invalidateSessionRecovery();
      this.setStatus('active');
      this.breakerTrips = 0;
      this.degradedUntil = 0;
    }
  }

  private refill(): void {
    const now: number = this.clock.now();
    if (now < this.lastRefillAt) {
      // The clock stepped backward (only possible with an injected wall clock).
      // Re-anchor instead of waiting for the clock to catch up, and cap every
      // cooldown window at its configured maximum so a pre-step timestamp
      // cannot pause acquisition for the width of the step.
      this.lastRefillAt = now;
      this.cooldownUntil = Math.min(this.cooldownUntil, now + this.cooldownMaxMs);
      this.rateLimitUntil = Math.min(this.rateLimitUntil, now + this.cooldownBaseMs);
      this.degradedUntil = Math.min(this.degradedUntil, now + this.cooldownBaseMs);
      return;
    }
    const elapsed: number = now - this.lastRefillAt;
    if (elapsed <= 0) return;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed / this.effectiveRefillIntervalMs(now));
    this.lastRefillAt = now;
  }

  private delayMs(requestClass: GovernorRequestClass, allowWhenNeedsLogin = false): number {
    this.refreshBreaker();
    if (!allowWhenNeedsLogin && this.status === 'needs-login') {
      return Math.max(this.cooldownBaseMs, this.cooldownUntil - this.clock.now());
    }
    if (this.breaker === 'open') return Math.max(0, this.cooldownUntil - this.clock.now());
    const commandHeadroom: 0 | 1 = this.latestHeadroom > 0 && this.capacity >= 3 ? 1 : 0;
    const floor: number =
      requestClass === 'latest'
        ? 0
        : requestClass === 'command'
          ? this.latestHeadroom
          : this.latestHeadroom + commandHeadroom;
    const required: number = floor + 1;
    if (this.tokens >= required) return 0;
    return Math.ceil((required - this.tokens) * this.effectiveRefillIntervalMs(this.clock.now()));
  }

  private effectiveRefillIntervalMs(now: number): number {
    const slowed: boolean =
      now < this.rateLimitUntil || (this.status === 'degraded' && now < this.degradedUntil);
    return this.refillIntervalMs * (slowed ? 2 : 1);
  }

  private withJitter(ms: number): number {
    if (this.jitterRatio <= 0) return ms;
    const factor: number = 1 + (this.random() * 2 - 1) * this.jitterRatio;
    return Math.max(1, Math.round(ms * factor));
  }

  private pruneRequestTimes(now: number): void {
    const cutoff: number = now - 60_000;
    while (this.requestTimes.length && this.requestTimes[0] < cutoff) this.requestTimes.shift();
  }

  private incrementOutcome(requestClass: GovernorRequestClass, outcome: GovernorOutcome, count = 1): void {
    this.outcomeEvents.push({ at: this.clock.now(), requestClass, outcome, count });
    this.pruneHourlyEvents(this.clock.now());
  }

  private setStatus(status: AccountSessionStatus): void {
    if (this.status === status) return;
    const previous: AccountSessionStatus = this.status;
    this.status = status;
    this.emitEvent('session.status_changed', { previous, sessionStatus: status });
  }

  private invalidateSessionRecovery(): void {
    this.recoveryToken = undefined;
  }

  private emitEvent(event: string, fields: Record<string, unknown>): void {
    try {
      this.onEvent?.(event, fields);
    } catch {
      // Observability must never change crawler control flow.
    }
  }

  private pruneHourlyEvents(now: number): void {
    const cutoff: number = now - 60 * 60 * 1000;
    while (this.outcomeEvents.length && this.outcomeEvents[0].at < cutoff) this.outcomeEvents.shift();
    while (this.activityEvents.length && this.activityEvents[0].at < cutoff) this.activityEvents.shift();
  }
}

export function withGovernor(
  gateway: WeiboGateway,
  governor: AccountSessionGovernor,
  requestClass: GovernorRequestClass,
  options: { malformedIsTransient?: boolean } = {},
): WeiboGateway {
  return {
    async queryMessages(groupId, maxMid, count, onTiming) {
      return governor.execute(requestClass, () => gateway.queryMessages(groupId, maxMid, count), {
        ...options,
        onTiming,
      });
    },
  };
}
