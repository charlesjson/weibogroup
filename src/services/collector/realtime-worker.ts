import type { Page } from 'playwright';
import type { AppConfig } from '../../config.js';
import type { Logger } from '../../logger.js';
import { runRealtimeListener } from '../../weibo/realtime.js';
import { expBackoffMs } from '../../utils/backoff.js';
import { gotoWithRetry, sleepInterruptibly } from '../../utils/navigation.js';
import type { LatestScheduler } from './latest-scheduler.js';

export async function runRealtimeWorker(
  page: Page,
  config: AppConfig,
  userId: string,
  scheduler: LatestScheduler,
  shouldStop: () => boolean,
  log: Logger,
  onRealtimeEvent?: (seenAt: number) => void,
): Promise<void> {
  let startupFailures = 0;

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
          onRealtimeEvent?.(Math.floor(Date.now() / 1000));
          await scheduler.trigger(event.groupId, event.currentVersion ? `realtime:${event.currentVersion}` : 'realtime');
        },
      });
      if (shouldStop() || page.isClosed()) return;
      log.warn('realtime listener exited unexpectedly, restarting');
    } catch (error) {
      if (shouldStop() || page.isClosed()) return;
      startupFailures += 1;
      const backoffMs = expBackoffMs(5_000, startupFailures, 60_000);
      log.warn(
        { err: error instanceof Error ? error.message : String(error), startupFailures, backoffMs },
        'realtime worker failed, retrying in background',
      );
      if (!(await sleepInterruptibly(backoffMs, shouldStop))) return;
    }
  }
}
