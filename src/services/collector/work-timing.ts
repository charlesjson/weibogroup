import { performance } from 'node:perf_hooks';
import type { Logger } from '../../logger.js';

/** One serial quantum. Durations use a monotonic clock; no payloads or errors are serialized. */
export class WorkTiming {
  private readonly started = performance.now();
  private readonly durations: Record<string, number> = {};
  readonly fields: Record<string, unknown> = {};

  constructor(private readonly log: Logger, private readonly slowMs = 5000) {}

  async measure<T>(phase: string, action: () => Promise<T>): Promise<T> {
    const started = performance.now();
    const timer = setTimeout(() => this.log.warn({
      ...this.fields, phase, phaseElapsedMs: Math.round(performance.now() - started),
      elapsedMs: Math.round(performance.now() - this.started),
    }, 'collector phase still running'), this.slowMs);
    timer.unref();
    try {
      return await action();
    } catch (error) {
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
    this.log.info({ ...this.fields, outcome,
      elapsedMs: Math.round(performance.now() - this.started),
      ...Object.fromEntries(Object.entries(this.durations).map(([key, value]) => [key, Math.round(value)])),
    }, 'collector quantum timing');
  }
}
