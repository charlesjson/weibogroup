import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import { rootLogger, type Logger } from '../../logger.js';
import type { WeiboMessage } from '../../weibo/api.js';
import type { WeiboGateway } from '../../weibo/gateway.js';
import { persistBatch, type PersistBatchResult } from '../../weibo/persist.js';
import type { EventPublisher } from '../../event-bus.js';
import type { FidWorkQueue } from './fid-queue.js';
import type { ResolvedGroup } from './types.js';
import type { AccountSessionGovernor } from './governor.js';
import type { IngestSource } from '../../notify/ingest-sources.js';
import { buildAlertEventPayload } from '../../notify/alert-payload.js';
import { avatarCacheIdentity, scheduleAvatarPrefetch, type AvatarPrefetchDatabase } from '../avatar-prefetch.js';
import { prefetchWeiboEmojiAssets } from '../../viewer/services/weibo/emoji-assets.js';
export type { IngestSource } from '../../notify/ingest-sources.js';

/** Capability the ingest pipeline actually needs from the database. */
type IngestDb = Pick<ChatDatabase, 'messages' | 'groups' | 'alerts' | 'quoteRepairs'> & Partial<Pick<ChatDatabase, 'emojis'>>;
type TransactionalIngestDb = Pick<ChatDatabase, 'messages' | 'groups' | 'alerts' | 'withTransaction'> & Partial<Pick<ChatDatabase, 'emojis'>>;

const collectorLog: Logger = rootLogger.child({ module: 'collector' });

/**
 * Sources that count as a liveness signal (refresh lastPollAt). Note this is
 * NOT alert policy: every source enters the durable matcher outbox, and
 * individual monitor rules decide which sources may alert (rule.ingestSources),
 * so startup/catch-up/history matching is explicitly configurable instead of
 * being hard-coded at ingestion time.
 */
const LIVE_SOURCES: ReadonlySet<IngestSource> = new Set(['realtime', 'latest-poll']);

export interface IngestOptions {
  /**
   * 'standard' (default): rows are alert-eligible and enter the matcher outbox;
   * which sources actually alert is per-rule policy (rule.ingestSources).
   * 'silent-bulk': rows are persisted non-eligible and skip the outbox entirely —
   * for offline mass imports (CLI history crawler) that must never flood
   * alert_events or be resurrected by the crash-recovery backfill.
   */
  alertPolicy?: 'standard' | 'silent-bulk';
}

export async function persistMessages(
  db: IngestDb,
  group: ResolvedGroup,
  messages: WeiboMessage[],
  fidQueue: FidWorkQueue | undefined,
  source: IngestSource,
  options: IngestOptions = {},
): Promise<PersistBatchResult> {
  const live = LIVE_SOURCES.has(source);
  const silent = options.alertPolicy === 'silent-bulk';
  // alertEligible is the durable crash-recovery flag: an eligible row may be
  // re-injected into the outbox by the matcher's backfill after a crash.
  const result = await persistBatch(db, group.accountId, group.id, messages, {
    source,
    alertEligible: !silent,
    deferQuoteResolution: true,
  });

  if (db.emojis && result.emojiFilenames.size > 0) {
    void prefetchWeiboEmojiAssets(db.emojis, result.emojiFilenames);
  }

  if (fidQueue && result.fidOwners.size > 0) {
    for (const [fid, messageIds] of result.fidOwners) {
      fidQueue.enqueue(group.accountId, group.id, fid, messageIds);
    }
  }

  if (live) {
    await db.groups.updateState(group.accountId, group.id, {
      touchLastPollAt: true,
    });
  }

  // Write alert events into the DB outbox. matcher will consume them and
  // backfill any missed rows if the process crashes mid-batch.
  if (!silent && result.saved > 0) {
    const alertMessages = messages
      .filter((msg) => result.savedMessageIds.has(String(msg.mid ?? msg.id ?? '')))
      .map((msg) => {
        const fromUser = msg.from_user as Record<string, unknown> | undefined;
        return {
          messageId: String(msg.mid ?? msg.id ?? ''),
          content: String(msg.content || ''),
          accountId: group.accountId,
          groupId: group.id,
          groupName: group.name,
          senderUid: String(msg.from_uid ?? fromUser?.idstr ?? fromUser?.id ?? ''),
          senderName: String(fromUser?.screen_name ?? fromUser?.name ?? msg.from_uid ?? ''),
          messageTime: typeof msg.time === 'number' ? msg.time : undefined,
        };
      });
    if (alertMessages.length > 0) {
      // withTransaction() gives every repo the same pg Client. Concurrent
      // client.query() calls are deprecated (and unsupported in pg 9), so keep
      // outbox writes in the same explicit sequence as the message writes.
      for (const msg of alertMessages) {
        await db.alerts.insertAlertEvent({
          accountId: group.accountId,
          groupId: group.id,
          messageId: msg.messageId,
          source,
          payloadJson: buildAlertEventPayload({
            content: msg.content,
            senderUid: msg.senderUid,
            senderName: msg.senderName,
            messageTime: msg.messageTime,
            groupName: group.name,
          }),
        });
      }
      collectorLog.info({ groupId: group.id, inserted: alertMessages.length }, 'collector queued alert_events');
    }
  }

  return result;
}

export async function persistMessagesAtomically(
  db: TransactionalIngestDb,
  group: ResolvedGroup,
  messages: WeiboMessage[],
  fidQueue: FidWorkQueue | undefined,
  source: IngestSource,
  afterPersist?: (tx: IngestDb, result: PersistBatchResult) => Promise<void>,
  options: IngestOptions = {},
): Promise<PersistBatchResult> {
  const avatarsByUid = new Map<string, string>();
  for (const message of messages) {
    const user = message.from_user;
    if (!user) continue;
    const uid = String(message.from_uid ?? user.idstr ?? user.id ?? '');
    const url = user.profile_image_url ?? user.avatar_large ?? user.avatar_hd;
    if (uid && typeof url === 'string') avatarsByUid.set(uid, url);
  }
  const previousAvatars = await db.messages.getUserAvatarUrls(group.accountId, [...avatarsByUid.keys()]);
  const previousAvatarByUid = new Map(previousAvatars.map(({ uid, avatarUrl }) => [uid, avatarUrl]));

  const result = await db.withTransaction(async (tx) => {
    const persisted = await persistMessages(tx, group, messages, undefined, source, options);
    await afterPersist?.(tx, persisted);
    return persisted;
  });

  // The transaction-scoped repositories are closed by the time this function
  // returns. Capture bytes through the parent database instead of issuing
  // asynchronous work against a released transaction client.
  if (db.emojis && result.emojiFilenames.size > 0) {
    void prefetchWeiboEmojiAssets(db.emojis, result.emojiFilenames);
  }

  // Profile images arrive with messages before the next roster/profile scrape.
  // Queue their bytes after commit so the avatar cache never uses a released
  // transaction connection.
  const avatarDb = db as unknown as Partial<AvatarPrefetchDatabase>;
  if (avatarDb.accounts) {
    const requests = [...avatarsByUid].map(([uid, url]) => {
      const previousUrl = previousAvatarByUid.get(uid);
      const previousKey = previousUrl ? avatarCacheIdentity(group.accountId, previousUrl) : undefined;
      const nextKey = avatarCacheIdentity(group.accountId, url);
      if (previousKey && nextKey && previousKey === nextKey) return undefined;
      return { url, refresh: Boolean(previousKey && nextKey && previousKey !== nextKey) };
    }).filter((request): request is { url: string; refresh: boolean } => request !== undefined);
    scheduleAvatarPrefetch(db as unknown as AvatarPrefetchDatabase, group.accountId, requests);
  }

  if (fidQueue && result.fidOwners.size > 0) {
    for (const [fid, messageIds] of result.fidOwners) {
      fidQueue.enqueue(group.accountId, group.id, fid, messageIds);
    }
  }

  return result;
}

export async function publishLatestUpdate(publisher: EventPublisher, group: ResolvedGroup, p: PersistBatchResult, source: string): Promise<void> {
  if (!p.newestMid) return;

  await publisher.publishGroupUpdated({
    type: 'group-updated',
    accountId: group.accountId,
    groupId: group.id,
    newestMessageId: p.newestMid,
    lastMessageTime: p.lastMessageTime,
    source,
  });
}

export async function pollLatest(
  db: TransactionalIngestDb,
  gateway: WeiboGateway,
  config: AppConfig,
  publisher: EventPublisher,
  group: ResolvedGroup,
  source: string,
  fidQueue: FidWorkQueue,
  log: Logger,
  governor?: AccountSessionGovernor,
): Promise<void> {
  const result = await gateway.queryMessages(group.id, '0', config.queryCount);
  const messages = result.messages || [];
  // Realtime push and fallback-timer polling are the only alert-raising paths.
  const ingestSource: IngestSource = source.startsWith('realtime') ? 'realtime' : 'latest-poll';
  const p = await persistMessagesAtomically(db, group, messages, fidQueue, ingestSource, async (tx, page) => {
    if (page.newestMid && page.oldestMid) {
      await tx.groups.recordLatestPageCoverage(group.accountId, group.id, page.newestMid, page.oldestMid, config.queryCount);
    }
  });
  governor?.recordPagePersisted(p.saved);
  log.info({
    source,
    fetched: messages.length,
    saved: p.saved,
    inserted: p.savedMessageIds.size,
    newest: p.newestMid ?? null,
  }, 'latest poll');
  if (p.saved > 0) await publishLatestUpdate(publisher, group, p, source);
}
