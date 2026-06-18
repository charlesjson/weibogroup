/**
 * Shared message-persistence helpers for the Weibo group-chat pipeline.
 *
 * Every code path that saves a batch of raw WeiboMessage records follows the
 * same pattern: normalize → upsert user → upsert message → upsert assets →
 * collect fids → compute ID aggregates. This module extracts that loop so the
 * four call sites (collector polling, history crawl, viewer sync-latest,
 * viewer fetch-older) share one implementation.
 */

import type { ChatDatabase } from '../db/index.js';
import { normalizeMessage } from './normalizer.js';
import { compareMessageId } from '../utils/message-id.js';
import type { WeiboMessage } from './api.js';

export interface PersistBatchResult {
  /** Number of messages inserted or updated (0 for unchanged rows). */
  saved: number;
  /** Message IDs that were inserted for the first time in this batch. */
  savedMessageIds: Set<string>;
  /** Smallest message ID in the batch (MIN semantics). */
  oldestMid?: string;
  /** Largest message ID in the batch (MAX semantics). */
  newestMid?: string;
  /** Latest `time` value in the batch (seconds), or undefined. */
  lastMessageTime?: number;
  /** Map from fid → set of message IDs that reference it. Caller may fetch
   *  fid metadata (requires Playwright page) and upsertAsset afterwards. */
  fidOwners: Map<string, Set<string>>;
}

/**
 * Normalize, classify, and upsert a batch of raw API messages into the DB.
 *
 * Does NOT fetch fid/file metadata — that step needs a Playwright page
 * (`queryFileMeta`). The caller should iterate `result.fidOwners` afterwards.
 */
export async function persistBatch(
  db: ChatDatabase,
  accountId: string,
  groupId: string,
  rawMessages: WeiboMessage[],
): Promise<PersistBatchResult> {
  let saved = 0;
  const savedMessageIds = new Set<string>();
  const fidOwners = new Map<string, Set<string>>();
  let newestMid: string | undefined;
  let oldestMid: string | undefined;
  let lastMessageTime: number | undefined;

  for (const raw of rawMessages) {
    const normalized = normalizeMessage(accountId, groupId, raw);

    if (normalized.user) await db.upsertUser(normalized.user);
    let write: { changed: boolean; inserted: boolean };
    try {
      write = await db.upsertMessage(normalized.message);
    } catch (error) {
      throw new Error(
        `persistBatch: upsertMessage failed for ${accountId}/${groupId}/${normalized.message.messageId}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (write.changed) {
      saved += 1;
      if (write.inserted) savedMessageIds.add(normalized.message.messageId);
    }

    for (const asset of normalized.assets) await db.upsertAsset(asset);

    const mid = normalized.message.messageId;
    if (!newestMid || compareMessageId(mid, newestMid) > 0) newestMid = mid;
    if (!oldestMid || compareMessageId(mid, oldestMid) < 0) oldestMid = mid;

    const t = normalized.message.messageTime;
    if (typeof t === 'number' && (!lastMessageTime || t > lastMessageTime)) lastMessageTime = t;

    for (const fid of normalized.fids) {
      if (!fidOwners.has(fid)) fidOwners.set(fid, new Set());
      fidOwners.get(fid)!.add(mid);
    }
  }

  return { saved, savedMessageIds, oldestMid, newestMid, lastMessageTime, fidOwners };
}
