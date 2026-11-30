import { performance } from 'node:perf_hooks';
import type { Logger } from '../../logger.js';

/** One serial quantum. Durations use a monotonic clock; no payloads or errors are serialized. */
export class WorkTiming {
  private readonly started: number = performance.now();
  private readonly durations: Record<string, number> = {};
  readonly fields: Record<string, unknown> = {};

  constructor(
    private readonly log: Logger,
    private readonly slowMs = 5000,
  ) {}

  async measure<T>(phase: string, action: () => Promise<T>): Promise<T> {
    const started: number = performance.now();
    const timer: ReturnType<typeof setTimeout> = setTimeout(
      () =>
        this.log.warn(
          {
            ...this.fields,
            phase,
            phaseElapsedMs: Math.round(performance.now() - started),
            elapsedMs: Math.round(performance.now() - this.started),
          },
          'collector phase still running',
        ),
      this.slowMs,
    );
    timer.unref();
    try {
      return await action();
    } catch (error: unknown) {
      this.fields.failedPhase = phase;
      this.fields.errorType = error instanceof Error ? error.name : typeof error;
      throw error;
    } finally {
      clearTimeout(timer);
      this.durations[`${phase}Ms`] = (this.durations[`${phase}Ms`] ?? 0) + performance.now() - started;
    }
  }

  finish(outcome: string, minimumMs = 0): void {
    if (performance.now() - this.started < minimumMs && !this.fields.failedPhase) return;
    this.log.info(
      {
        ...this.fields,
        outcome,
        elapsedMs: Math.round(performance.now() - this.started),
        ...Object.fromEntries(Object.entries(this.durations).map(([key, value]) => [key, Math.round(value)])),
      },
      'collector quantum timing',
    );
  }
}

/** Ignore small wall-clock corrections; a real laptop sleep is much larger. */
export const HOST_SUSPEND_MIN_DRIFT_MS: number = Number(process.env.HOST_SUSPEND_MIN_DRIFT_MS || 120_000);

export function monotonicNowMs(): number {
  return performance.now();
}

export interface ClockSample {
  wallMs: number;
  monotonicMs: number;
}

/**
 * Linux's monotonic clock pauses across system suspend while wall time keeps
 * advancing. Comparing the two consecutive elapsed durations distinguishes a
 * host sleep from an ordinary slow/blocked event-loop tick.
 */
export function detectHostSuspendMs(
  previous: ClockSample,
  current: ClockSample,
  minDriftMs = HOST_SUSPEND_MIN_DRIFT_MS,
): number | undefined {
  const wallElapsed: number = current.wallMs - previous.wallMs;
  const monotonicElapsed: number = current.monotonicMs - previous.monotonicMs;
  if (wallElapsed < 0 || monotonicElapsed < 0) return undefined;
  const suspendMs: number = wallElapsed - monotonicElapsed;
  return suspendMs >= Math.max(1, minDriftMs) ? suspendMs : undefined;
}
