import type { WeiboReader } from '../../weibo/api.js';
import { ChatDatabase } from '../../db/index.js';
import type { Logger } from '../../logger.js';
import { queryFileMeta } from '../../weibo/api.js';
import { isRecord } from '../../utils/helpers.js';
import type { AccountSessionGovernor } from './governor.js';

export interface FidWorkQueue {
  enqueue(accountId: string, groupId: string, fid: string, messageIds: Set<string>): void;
  /** Flush remaining work, but never block shutdown past the deadline; leftovers are discarded. */
  drain(maxWaitMs?: number): Promise<void>;
}

export async function enqueueMissingFidRepairs(
  db: Pick<ChatDatabase, 'messages'>,
  accountId: string,
  queue: FidWorkQueue,
  groupId?: string,
): Promise<number> {
  const assets: Awaited<ReturnType<typeof db.messages.listBrokenFidAssets>> =
    await db.messages.listBrokenFidAssets({ accountId, groupId });
  const grouped = new Map<string, { groupId: string; fid: string; messageIds: Set<string> }>();
  for (const asset of assets) {
    const key: string = `${asset.groupId}:${asset.assetKey}`;
    const entry: { groupId: string; fid: string; messageIds: Set<string> } = grouped.get(key) ?? {
      groupId: asset.groupId,
      fid: asset.assetKey,
      messageIds: new Set<string>(),
    };
    entry.messageIds.add(asset.messageId);
    grouped.set(key, entry);
  }
  for (const entry of grouped.values()) {
    queue.enqueue(accountId, entry.groupId, entry.fid, entry.messageIds);
  }
  return assets.length;
}

interface FidTask {
  accountId: string;
  groupId: string;
  fid: string;
  messageIds: Set<string>;
}

/**
 * Bounded fid-metadata enrichment queue (F-FID).
 *
 * fid metadata is a best-effort enrichment — losing it costs a thumbnail title,
 * not message data — so under pressure the queue sheds load instead of growing
 * without bound during a deep backfill: entries dedupe by (account, group, fid)
 * with merged message-id sets, the pending set is capped (oldest dropped), and
 * drain() flushes with a deadline so it can never wedge collector shutdown.
 */
export function createFidWorkQueue(
  db: ChatDatabase,
  page: WeiboReader,
  log: Logger,
  governor?: AccountSessionGovernor,
): FidWorkQueue {
  const MAX_CONCURRENT = 2 satisfies number;
  const MAX_PENDING: number = Number(process.env.FID_QUEUE_MAX_PENDING || 500);
  let active: number = 0;
  let stopped: boolean = false;
  let failedTotal = 0;
  let droppedTotal: number = 0;
  // Insertion-ordered map = FIFO queue with O(1) dedup/merge by task key.
  const pending = new Map<string, FidTask>();

  async function runOne(task: FidTask): Promise<void> {
    try {
      const meta: unknown = governor
        ? await governor.execute('job', () => queryFileMeta(page, task.fid), { malformedIsTransient: true })
        : await queryFileMeta(page, task.fid);
      if (!isRecord(meta) || typeof meta.filename !== 'string' || !meta.filename.trim())
        throw new Error('FID response has no filename');
      // Prefer msget (original file) over msget_thumbnail — the thumbnail
      // endpoint caps at 600px regardless of imageType=origin.
      const thumbUrl: string = `https://upload.api.weibo.com/2/mss/msget?fid=${encodeURIComponent(task.fid)}&source=209678993`;
      for (const messageId of task.messageIds) {
        await db.messages.upsertAsset({
          accountId: task.accountId,
          groupId: task.groupId,
          messageId,
          assetType: 'fid',
          assetKey: task.fid,
          url: thumbUrl,
          title: meta.filename,
          rawJson: meta,
        });
      }
    } catch (error: unknown) {
      failedTotal++;
      log.warn(
        { fid: task.fid, err: error instanceof Error ? error.message : String(error) },
        'failed to fetch fid meta',
      );
    }
  }

  function next(): void {
    if (active >= MAX_CONCURRENT) return;
    const entry: IteratorResult<[string, FidTask], undefined> = pending.entries().next();
    if (entry.done) return;
    const [key, task]: [string, FidTask] = entry.value;
    pending.delete(key);
    active += 1;
    runOne(task).finally(() => {
      active -= 1;
      next();
    });
  }

  return {
    enqueue(accountId: string, groupId: string, fid: string, messageIds: Set<string>): void {
      if (stopped) return;
      const key: string = `${accountId}:${groupId}:${fid}`;
      const existing: FidTask | undefined = pending.get(key);
      if (existing) {
        // Same asset queued again (re-crawled page): merge message ids, keep position.
        for (const id of messageIds) existing.messageIds.add(id);
        return;
      }
      if (pending.size >= MAX_PENDING) {
        // Shed the oldest entry; enrichment is retried naturally on re-crawl.
        const oldestKey: string | undefined = pending.keys().next().value;
        if (oldestKey !== undefined) pending.delete(oldestKey);
        droppedTotal += 1;
        if (droppedTotal === 1 || droppedTotal % 100 === 0) {
          log.warn(
            { dropped: droppedTotal, cap: MAX_PENDING },
            'fid queue over capacity; dropping oldest entries',
          );
        }
      }
      pending.set(key, { accountId, groupId, fid, messageIds: new Set(messageIds) });
      next();
    },
    async drain(maxWaitMs = Number(process.env.FID_QUEUE_DRAIN_TIMEOUT_MS || 15_000)): Promise<void> {
      stopped = true;
      const deadline: number = Date.now() + Math.max(0, maxWaitMs);
      while ((pending.size > 0 || active > 0) && Date.now() < deadline) {
        next();
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (pending.size > 0 || active > 0) {
        log.warn({ pending: pending.size, active }, 'fid queue drain deadline reached; discarding leftovers');
        pending.clear();
        throw new Error('Attachment drain deadline reached; missing metadata will be retried');
      }
      if (failedTotal || droppedTotal)
        throw new Error('Attachment enrichment incomplete; missing metadata will be retried');
    },
  };
}
