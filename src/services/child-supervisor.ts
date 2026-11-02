import type { ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';

/** Restart crashed service processes without racing shutdown or busy-looping. */
export async function superviseChild(options: {
  launch: () => ChildProcess;
  signal: AbortSignal;
  onRestart: (delayMs: number) => void;
  initialDelayMs?: number;
  maxDelayMs?: number;
}): Promise<void> {
  const initialDelay = options.initialDelayMs ?? 2_000;
  const maxDelay = options.maxDelayMs ?? 30_000;
  let retryDelay = initialDelay;
  while (!options.signal.aborted) {
    const startedAt = performance.now();
    const crashed = await new Promise<boolean>((resolve) => {
      let child: ChildProcess;
      try {
        child = options.launch();
      } catch {
        resolve(true);
        return;
      }
      const stop = () => child.kill(options.signal.reason === 'SIGINT' ? 'SIGINT' : 'SIGTERM');
      options.signal.addEventListener('abort', stop, { once: true });
      // 'close' follows both spawn errors and exit; it drains stdio before retry.
      child.once('error', () => undefined);
      child.once('close', (code) => {
        options.signal.removeEventListener('abort', stop);
        resolve(code !== 0);
      });
      if (options.signal.aborted) stop();
    });
    if (options.signal.aborted || !crashed) return;
    if (performance.now() - startedAt >= 60_000) retryDelay = initialDelay;
    options.onRestart(retryDelay);
    try {
      await delay(retryDelay, undefined, { signal: options.signal });
    } catch (error) {
      if (options.signal.aborted) return;
      throw error;
    }
    retryDelay = Math.min(maxDelay, retryDelay * 2);
  }
}
