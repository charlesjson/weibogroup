import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import { rootLogger, type Logger } from '../../logger.js';
import type { WeiboMessage } from '../../weibo/api.js';
import type { WeiboGateway } from '../../weibo/gateway.js';
import { persistBatch, type PersistBatchResult } from '../../weibo/persist.js';
import type { EventPublisher } from '../../event-bus.js';
import type { FidWorkQueue } from './fid-queue.js';
import type { ResolvedGroup } from './types.js';

/** Capability the ingest pipeline actually needs from the database. */
type IngestDb = Pick<ChatDatabase, 'messages' | 'groups' | 'alerts'>;
type TransactionalIngestDb = IngestDb & Pick<ChatDatabase, 'withTransaction'>;

const collectorLog: Logger = rootLogger.child({ module: 'collector' });

/**
 * Every collector write path is one of these. The set below is the single place
 * where source is mapped to alert policy (P0-5 / F-A): only live pipelines may
 * raise Telegram alerts; history backfills, catch-up jobs, and startup gap-fills
 * persist + index messages with alert_eligible = 0, durably.
 */
export type IngestSource =
  | 'realtime'
  | 'latest-poll'
  | 'startup'
  | 'catchup'
  | 'backfill'
  | 'manual-history'
  | 'viewer-sync'
  | 'viewer-older';

const ALERT_ELIGIBLE_SOURCES: ReadonlySet<IngestSource> = new Set(['realtime', 'latest-poll']);

export async function persistMessages(
  db: IngestDb,
  group: ResolvedGroup,
  messages: WeiboMessage[],
  fidQueue: FidWorkQueue | undefined,
  source: IngestSource,
): Promise<PersistBatchResult> {
  const notify = ALERT_ELIGIBLE_SOURCES.has(source);
  const result = await persistBatch(db, group.accountId, group.id, messages, {
    source,
    alertEligible: notify,
  });

  if (fidQueue && result.fidOwners.size > 0) {
    for (const [fid, messageIds] of result.fidOwners) {
      fidQueue.enqueue(group.accountId, group.id, fid, messageIds);
    }
  }

  if (notify) {
    await db.groups.updateState(group.accountId, group.id, {
      lastPollAt: Math.floor(Date.now() / 1000),
    });
  }

  // Write alert events into the DB outbox. matcher will consume them and
  // backfill any missed rows if the process crashes mid-batch.
  if (notify && result.saved > 0) {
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
      await Promise.all(alertMessages.map((msg) => (
        db.alerts.insertAlertEvent({
          accountId: group.accountId,
          groupId: group.id,
          messageId: msg.messageId,
          source: 'weibo-collector',
          payloadJson: JSON.stringify({
            content: msg.content,
            senderUid: msg.senderUid,
            senderName: msg.senderName,
            messageTime: msg.messageTime,
            groupName: group.name,
          }),
        })
      )));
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
): Promise<PersistBatchResult> {
  const result = await db.withTransaction(async (tx) => {
    const persisted = await persistMessages(tx, group, messages, undefined, source);
    await afterPersist?.(tx, persisted);
    return persisted;
  });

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
): Promise<void> {
  const result = await gateway.queryMessages(group.id, '0', config.queryCount);
  const messages = result.messages || [];
  // Realtime push and fallback-timer polling are the only alert-raising paths.
  const ingestSource: IngestSource = source.startsWith('realtime') ? 'realtime' : 'latest-poll';
  const p = await persistMessagesAtomically(db, group, messages, fidQueue, ingestSource);
  log.info({
    source,
    fetched: messages.length,
    saved: p.saved,
    inserted: p.savedMessageIds.size,
    newest: p.newestMid ?? null,
  }, 'latest poll');
  if (p.saved > 0) await publishLatestUpdate(publisher, group, p, source);
}
