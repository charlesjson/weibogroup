import type { Page } from 'playwright';
import { ChatDatabase } from '../../db/index.js';
import type { Logger } from '../../logger.js';
import { queryFileMeta } from '../../weibo/api.js';
import { isRecord } from '../../utils/helpers.js';

export interface FidWorkQueue {
  enqueue(accountId: string, groupId: string, fid: string, messageIds: Set<string>): void;
  drain(): Promise<void>;
}

export function createFidWorkQueue(
  db: ChatDatabase,
  page: Page,
  log: Logger,
): FidWorkQueue {
  const MAX_CONCURRENT = 2;
  let active = 0;
  const pending: Array<() => Promise<void>> = [];

  async function runOne(
    db: ChatDatabase,
    accountId: string,
    groupId: string,
    fid: string,
    messageIds: Set<string>,
  ): Promise<void> {
    try {
      const meta = await queryFileMeta(page, fid);
      const metaRecord = isRecord(meta) ? meta : {};
      // Prefer msget (original file) over msget_thumbnail — the thumbnail
      // endpoint caps at 600px regardless of imageType=origin.
      const thumbUrl = `https://upload.api.weibo.com/2/mss/msget?fid=${encodeURIComponent(fid)}&source=209678993`;
      for (const messageId of messageIds) {
        await db.messages.upsertAsset({
          accountId,
          groupId,
          messageId,
          assetType: 'fid',
          assetKey: fid,
          url: thumbUrl,
          title: String(metaRecord.filename ?? fid),
          rawJson: meta,
        });
      }
    } catch (error) {
      log.warn({ fid, err: error instanceof Error ? error.message : String(error) }, 'failed to fetch fid meta');
    }
  }

  function next(): void {
    if (!pending.length) return;
    const task = pending.shift()!;
    active += 1;
    task().finally(() => {
      active -= 1;
      next();
    });
  }

  return {
    enqueue(accountId: string, groupId: string, fid: string, messageIds: Set<string>): void {
      pending.push(() => runOne(db, accountId, groupId, fid, messageIds));
      if (active < MAX_CONCURRENT) next();
    },
    async drain(): Promise<void> {
      // Wait until all pending + active work is done, ignoring errors.
      while (pending.length > 0 || active > 0) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
  };
}
