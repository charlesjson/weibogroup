/**
 * Shared message-persistence helpers for the Weibo group-chat pipeline.
 *
 * Every code path that saves a batch of raw WeiboMessage records follows the
 * same pattern: normalize → upsert user → upsert message → upsert assets →
 * collect fids → compute ID aggregates. All write paths (collector polling,
 * collector history jobs, viewer crawl commands, the CLI history crawler)
 * reach this loop through the one ingest module,
 * `services/collector/messages.ts#persistMessagesAtomically` — do not call persistBatch
 * from new code; go through the ingest module so alert policy stays in one place.
 */

import { WEIBO_MEDIA_TYPES } from '../types.js';
import { recallTargetIds } from './message-types.js';
import type { ChatDatabase } from '../db/index.js';
import { IMAGE_ASSET_TYPES, normalizeMessage, type NormalizedMessage } from './normalizer.js';
import { compareMessageId } from '../utils/message-id.js';
import { rootLogger } from '../logger.js';
import type { WeiboMessage } from './api.js';
import { BoundedOperationalError } from '../utils/error-summary.js';
import { extractWeiboEmojiFilenames } from './emoji.js';
import type { Logger } from 'pino';

const log: Logger<never, boolean> = rootLogger.child({ module: 'persist' });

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
  /** Legacy file-name emojis discovered in this batch. */
  emojiFilenames: Set<string>;
}

/** Declares which pipeline produced a batch and whether its rows may raise alerts. */
export interface IngestPolicy {
  source: string;
  alertEligible: boolean;
  deferQuoteResolution?: boolean;
  insertOnly?: boolean;
  recallPlaceholder?: boolean;
  onAlertMessage?: (message: NormalizedMessage['message']) => Promise<void>;
}

async function boundedDatabaseWrite<T>(context: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error: unknown) {
    throw new BoundedOperationalError(context, error);
  }
}

/**
 * Normalize, classify, and upsert a batch of raw API messages into the DB.
 *
 * Callers should declare their ingestion policy: `source` records provenance on
 * the row, `alertEligible` is the durable "may this ever alert" flag (F-A).
 * The default is fail-closed (`unknown` / not eligible), so a path that forgets
 * to declare itself can index messages but can never reach Telegram.
 *
 * Does NOT fetch fid/file metadata — that step needs a Playwright page
 * (`queryFileMeta`). The caller should iterate `result.fidOwners` afterwards.
 */
export async function persistBatch(
  db: Pick<ChatDatabase, 'messages'> & Partial<Pick<ChatDatabase, 'quoteRepairs'>>,
  accountId: string,
  groupId: string,
  rawMessages: WeiboMessage[],
  ingest: IngestPolicy = { source: 'unknown', alertEligible: false },
): Promise<PersistBatchResult> {
  let saved: number = 0;
  const savedMessageIds = new Set<string>();
  const fidOwners = new Map<string, Set<string>>();
  const emojiFilenames = new Set<string>();
  let newestMid: string | undefined;
  let oldestMid: string | undefined;
  let lastMessageTime: number | undefined;
  const quoteBatch: Array<{
    messageId: string;
    content: string | null;
    messageTime: number | null;
    inserted: boolean;
    changed: boolean;
    quote: unknown;
  }> = [];

  const normalizedMessages: NormalizedMessage[] = [];
  const usersByUid = new Map<string, NonNullable<NormalizedMessage['user']>>();

  for (const raw of rawMessages) {
    let normalized: NormalizedMessage;
    try {
      normalized = normalizeMessage(accountId, groupId, raw);
    } catch {
      throw new Error('Could not normalize a message; retry the entire page');
    }
    normalizedMessages.push(normalized);
    if (normalized.user) usersByUid.set(normalized.user.uid, normalized.user);
  }

  // A latest/history page commonly contains many messages from the same sender.
  // Upsert each sender once per page instead of issuing one user write per message.
  for (const user of usersByUid.values()) {
    await boundedDatabaseWrite(`persistBatch upsertUser failed for ${accountId}/${user.uid}`, () =>
      db.messages.upsertUser(user),
    );
  }

  for (const normalized of normalizedMessages) {
    normalized.message.source = ingest.source;
    normalized.message.alertEligible = ingest.alertEligible;
    const write = await boundedDatabaseWrite(
      `persistBatch upsertMessage failed for ${accountId}/${groupId}/${normalized.message.messageId}`,
      () => db.messages.upsertMessage(normalized.message, ingest.insertOnly, ingest.recallPlaceholder),
    );
    const { messageId: mid, mediaType } = normalized.message;
    if (ingest.insertOnly && !write.changed) {
      // A REST page or an older collector may already have stored a caption-only
      // image. A delayed push can supply the missing attachment, never author/text.
      if (mediaType !== WEIBO_MEDIA_TYPES.IMAGE || write.placeholder) continue;
      const stored = await db.messages.publicationState(accountId, groupId, mid);
      if (stored?.mediaType !== WEIBO_MEDIA_TYPES.IMAGE || stored.hasImage) continue;
      normalized.assets = normalized.assets.filter((asset) => IMAGE_ASSET_TYPES.includes(asset.assetType));
    }
    if (write.changed) {
      saved += 1;
      if (write.inserted) savedMessageIds.add(normalized.message.messageId);
    }

    if (ingest.recallPlaceholder === undefined && [331, 344].includes(normalized.message.messageType ?? 0)) {
      const targets = recallTargetIds((normalized.message.rawJson as WeiboMessage).ids);
      if (targets.length) await db.messages.markRecalled(accountId, groupId, targets);
    }
    if (!newestMid || compareMessageId(mid, newestMid) > 0) newestMid = mid;
    if (!oldestMid || compareMessageId(mid, oldestMid) < 0) oldestMid = mid;

    const t: number | undefined = normalized.message.messageTime;
    if (typeof t === 'number' && (!lastMessageTime || t > lastMessageTime)) lastMessageTime = t;

    if (write.placeholder) continue;
    if (write.newlyAlertable && ingest.alertEligible)
      await ingest.onAlertMessage?.({ ...normalized.message, ...write.canonical });

    // Track for quote resolution: forward (this message quotes someone) and
    // reverse (this message is newly inserted and might be quoted by others).
    quoteBatch.push({
      messageId: normalized.message.messageId,
      content: normalized.message.content ?? null,
      messageTime: normalized.message.messageTime ?? null,
      inserted: write.inserted,
      changed: write.changed,
      quote: normalized.message.quote,
    });

    for (const asset of normalized.assets) {
      await boundedDatabaseWrite(
        `persistBatch upsertAsset failed for ${accountId}/${groupId}/${normalized.message.messageId}/${asset.assetType}`,
        () => db.messages.upsertAsset(asset),
      );
    }

    for (const fid of normalized.fids) {
      if (!fidOwners.has(fid)) fidOwners.set(fid, new Set());
      fidOwners.get(fid)!.add(mid);
    }

    for (const filename of extractWeiboEmojiFilenames(normalized.message.content)) {
      emojiFilenames.add(filename);
    }
  }

  // After persisting, resolve quote links bidirectionally (forward + reverse).
  // This catches both new messages that quote existing ones and existing
  // messages whose quoted content was just inserted in this batch.
  if (quoteBatch.length > 0) {
    if (ingest.deferQuoteResolution) {
      // Durable work is committed together with messages, coverage and outbox.
      // The matcher repairs links independently, with a separate query budget.
      if (!db.quoteRepairs) throw new Error('Deferred quote resolution requires the durable repair queue');
      await db.quoteRepairs.enqueue(
        accountId,
        groupId,
        quoteBatch
          .filter((item) => item.changed || item.inserted || Boolean(item.quote))
          .map((item) => item.messageId),
      );
    } else {
      try {
        await db.messages.resolveQuotesForBatch(accountId, groupId, quoteBatch);
      } catch (error: unknown) {
        log.warn(
          { accountId, groupId, err: error instanceof Error ? error.message : String(error) },
          'quote resolution failed for batch',
        );
      }
    }
  }

  return { saved, savedMessageIds, oldestMid, newestMid, lastMessageTime, fidOwners, emojiFilenames };
}
