import type { ChatDatabase } from '../../db/index.js';
import { rootLogger } from '../../logger.js';

// Reuse the archive's quote resolver alongside the collector that enqueues
// these jobs. A slow repair never holds up ingestion or overlaps the next batch.
export function startQuoteRepairs(db: ChatDatabase): () => Promise<void> {
  let active: Promise<void> | undefined;
  const tick = (): void => {
    if (active) return;
    active = db.quoteRepairs
      .runBatch()
      .then(() => undefined)
      .catch(() => {
        rootLogger.error('quote repair loop failed');
      })
      .finally(() => {
        active = undefined;
      });
  };
  const timer: NodeJS.Timeout = setInterval(tick, 5000);
  tick();
  return async () => {
    clearInterval(timer);
    await active;
  };
}
