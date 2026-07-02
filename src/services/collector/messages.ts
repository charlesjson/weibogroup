import type { Page } from 'playwright';
import type { AppConfig } from '../../config.js';
import { ChatDatabase } from '../../db/index.js';
import { rootLogger, type Logger } from '../../logger.js';
import { queryGroupMessages, type WeiboMessage } from '../../weibo/api.js';
import { persistBatch, type PersistBatchResult } from '../../weibo/persist.js';
import type { EventPublisher } from '../../event-bus.js';
import type { FidWorkQueue } from './fid-queue.js';
import type { ResolvedGroup } from './types.js';

const collectorLog: Logger = rootLogger.child({ module: 'collector' });

export async function persistMessages(
  db: ChatDatabase,
  group: ResolvedGroup,
  messages: WeiboMessage[],
  fidQueue: FidWorkQueue | undefined,
  // Only realtime / latest-poll ingestion should raise Telegram alerts. History
  // backfills, catch-up jobs, and startup gap-fills persist + index messages but
  // must NOT flood the alert outbox with old messages (P0-5). Defaults to false
  // so any new caller is fail-closed (index-only) unless it opts in.
  notify = false,
): Promise<PersistBatchResult> {
  const result = await persistBatch(db, group.accountId, group.id, messages);

  if (fidQueue && result.fidOwners.size > 0) {
    for (const [fid, messageIds] of result.fidOwners) {
      fidQueue.enqueue(group.accountId, group.id, fid, messageIds);
    }
  }

  await db.groups.updateState(group.accountId, group.id, {
    lastPollAt: Math.floor(Date.now() / 1000),
  });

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
  db: ChatDatabase,
  page: Page,
  config: AppConfig,
  publisher: EventPublisher,
  group: ResolvedGroup,
  source: string,
  fidQueue: FidWorkQueue,
  log: Logger,
): Promise<void> {
  const result = await queryGroupMessages(page, group.id, '0', config.queryCount);
  const messages = result.messages || [];
  // Realtime + fallback-timer polling is the only path allowed to raise alerts.
  const p = await persistMessages(db, group, messages, fidQueue, true);
  log.info({
    source,
    fetched: messages.length,
    saved: p.saved,
    inserted: p.savedMessageIds.size,
    newest: p.newestMid ?? null,
  }, 'latest poll');
  if (p.saved > 0) await publishLatestUpdate(publisher, group, p, source);
}
