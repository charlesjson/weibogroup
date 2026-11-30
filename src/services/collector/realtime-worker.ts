import type { Page } from 'playwright';
import type { AppConfig } from '../../config.js';
import type { Logger } from '../../logger.js';
import { runRealtimeListener } from '../../weibo/realtime.js';
import { expBackoffMs } from '../../utils/backoff.js';
import { gotoWithRetry, sleepInterruptibly } from '../../utils/navigation.js';
import { classifyWeiboFailure, WeiboApiError } from '../../weibo/api.js';
import type { AccountSessionGovernor } from './governor.js';
import type { LatestScheduler } from './latest-scheduler.js';

export function recordRealtimeFailure(governor: AccountSessionGovernor, error: unknown): void {
  const message: string = error instanceof Error ? error.message : String(error);
  const statusMatch: RegExpMatchArray | null = message.match(/HTTP\s+(\d{3})/i);
  const code: ReturnType<typeof classifyWeiboFailure> = classifyWeiboFailure({
    status: statusMatch ? Number(statusMatch[1]) : undefined,
    rawText: message,
  });
  if (code === 'auth' || code === 'rate-limit' || code === 'risk-control') {
    governor.recordError('latest', new WeiboApiError(`realtime request failed (${code})`, code));
    return;
  }
  governor.recordError('latest', error);
}

export async function runRealtimeWorker(
  page: Page,
  config: AppConfig,
  userId: string,
  scheduler: LatestScheduler,
  shouldStop: () => boolean,
  log: Logger,
  onRealtimeEvent?: () => void,
  onFailure?: (error: unknown) => void,
): Promise<void> {
  let startupFailures: number = 0;

  // Ownership split:
  // - runRealtimeListener owns Bayeux reconnects and in-page recovery for an
  //   already-open realtime page.
  // - this outer loop only restarts the whole listener/page session when the
  //   inner loop exits or the initial navigation/setup throws.
  while (!shouldStop()) {
    try {
      await gotoWithRetry(page, config.chatUrl, 6, 'collector-realtime-init', shouldStop);
      startupFailures = 0;
      await runRealtimeListener(page, {
        userId,
        isTrackedGroup: (groupId: string) => scheduler.has(groupId),
        connectTimeoutMs: config.realtimeConnectTimeoutMs,
        shouldStop,
        recoverPage: async () => {
          await gotoWithRetry(page, config.chatUrl, 6, 'collector-realtime-recover', shouldStop);
        },
        log,
        onGroupEvent: async (event) => {
          log.info({ groupId: event.groupId, version: event.currentVersion }, 'realtime group event');
          onRealtimeEvent?.();
          await scheduler.trigger(
            event.groupId,
            event.currentVersion ? `realtime:${event.currentVersion}` : 'realtime',
          );
        },
        onFailure,
      });
      if (shouldStop() || page.isClosed()) return;
      log.warn('realtime listener exited unexpectedly, restarting');
    } catch (error: unknown) {
      if (shouldStop() || page.isClosed()) return;
      onFailure?.(error);
      startupFailures += 1;
      const backoffMs: number = expBackoffMs(5_000, startupFailures, 60_000);
      log.warn(
        { err: error instanceof Error ? error.message : String(error), startupFailures, backoffMs },
        'realtime worker failed, retrying in background',
      );
      if (!(await sleepInterruptibly(backoffMs, shouldStop))) return;
    }
  }
}
