import { isMessageId } from '../../utils/message-id.js';
import { WEIBO_MEDIA_TYPES } from '../../types.js';
import { recallTargetIds } from '../../weibo/message-types.js';
import { hasPublicationMedia } from '../../weibo/normalizer.js';
import type { GoSession } from '../../weibo/go-session.js';
import type { WeiboMessage } from '../../weibo/api.js';
import { isRecord } from '../../utils/helpers.js';
import { sleepInterruptibly } from '../../utils/navigation.js';
import type { LatestScheduler } from './latest-scheduler.js';
import type { ChatDatabase } from '../../db/index.js';
import type { WeiboGateway } from '../../weibo/gateway.js';
import type { ResolvedGroup } from './types.js';
import type { FidWorkQueue } from './fid-queue.js';
import type { EventPublisher } from '../../event-bus.js';
import { persistMessagesAtomically, publishLatestUpdate } from './messages.js';
import type { Logger } from '../../logger.js';
import type { AccountSessionGovernor } from './governor.js';

export function pushMessage(data: Record<string, unknown>): WeiboMessage | undefined {
  const info = data.info;
  if (
    !isRecord(info) ||
    !isMessageId(info.id) ||
    !/^\d+$/.test(String(info.gid ?? '')) ||
    typeof info.time !== 'number' ||
    info.time <= 0
  )
    return undefined;
  // For ordinary messages, require the sender and the actual text/asset payload.
  // A REST-shaped notice/recall is usable when it identifies its own row and
  // carries its template/recall marker. A bare target ID is only a refresh hint.
  const eventType = Number(data.sub_type ?? info.type);
  const type = Number(info.type ?? eventType);
  if (!Number.isSafeInteger(type)) return undefined;
  if ([322, 323, 324, 331, 333, 335, 337, 344, 499].includes(eventType)) {
    if (
      !(
        (typeof info.content === 'string' && info.content) ||
        (typeof info.template === 'string' && info.template) ||
        (typeof info.content_template === 'string' && info.content_template) ||
        (eventType === 331 && info.recall_status)
      )
    )
      return undefined;
    return { ...info, id: String(info.id), type };
  }
  if (
    eventType !== 321 ||
    !info.from_uid ||
    !isRecord(info.from_user) ||
    typeof info.media_type !== 'number' ||
    (info.content != null && typeof info.content !== 'string')
  )
    return undefined;
  const message = { ...info, id: String(info.id), type };
  if (info.media_type !== 0) {
    if (!hasPublicationMedia(message)) return undefined;
  } else if (!info.content) return undefined;
  return message;
}

type PublicationResult = 'processed' | 'refresh' | 'target-missing';

export async function persistPublication(
  db: ChatDatabase,
  publisher: EventPublisher,
  gateway: WeiboGateway,
  group: ResolvedGroup,
  fidQueue: FidWorkQueue | undefined,
  data: Record<string, unknown>,
): Promise<PublicationResult> {
  const info = data.info;
  if (!isRecord(info)) return 'refresh';
  const id = String(info.id ?? '');
  const eventType = Number(data.sub_type ?? info.type);
  // Attitude/reaction updates (sub_type=9999) are not persisted messages and
  // must not trigger redundant realtime-hint REST sweeps.
  if (eventType === 9999) return 'processed';
  const recallEvent = eventType === 331;
  const recalled = recallEvent ? recallTargetIds(info.ids) : [];
  let message = pushMessage(data);
  const fromPush = Boolean(message);
  if (!message && !recalled.length && isMessageId(info.id)) {
    // A delayed hint can already be older than the latest page. Read across
    // its exact MID, retaining only the matching row and no range coverage.
    const stored = await db.messages.publicationState(group.accountId, group.id, id);
    const expectsImage =
      info.media_type === WEIBO_MEDIA_TYPES.IMAGE || stored?.mediaType === WEIBO_MEDIA_TYPES.IMAGE;
    if (stored && (!expectsImage || (stored.mediaType === WEIBO_MEDIA_TYPES.IMAGE && stored.hasImage)))
      return 'processed';
    const page = await gateway.queryMessages(group.id, (BigInt(id) + 1n).toString(), 2);
    message = page.messages?.find((m) => String(m.id ?? m.mid) === id);
    if (
      !message ||
      ((message.media_type === WEIBO_MEDIA_TYPES.IMAGE || expectsImage) &&
        !hasPublicationMedia({ ...message, media_type: WEIBO_MEDIA_TYPES.IMAGE }))
    )
      return 'target-missing';
  }
  let changes = 0;
  if (message || recalled.length) {
    const result = await persistMessagesAtomically(
      db,
      group,
      message ? [message] : [],
      fidQueue,
      'realtime',
      async (tx) => {
        changes = await tx.messages.markRecalled(group.accountId, group.id, recalled);
      },
      {
        pushOnly: true,
        insertOnly: fromPush,
        recallPlaceholder:
          fromPush && recallEvent
            ? recalled.length > 0
              ? recalled.includes(id)
              : message?.type === 344
            : undefined,
      },
    );
    if (result.saved) await publishLatestUpdate(publisher, group, result, 'realtime');
    else if (changes) {
      const newestMessageId = await db.messages.newestMessageId(group.accountId, group.id);
      if (newestMessageId)
        await publisher.publishGroupUpdated({
          type: 'group-updated',
          accountId: group.accountId,
          groupId: group.id,
          newestMessageId,
          source: 'realtime-recall',
        });
    }
  }
  return message || recalled.length ? 'processed' : 'refresh';
}

export async function consumePush(
  session: GoSession,
  scheduler: LatestScheduler,
  governor: AccountSessionGovernor,
  apply: (groupId: string, event: Record<string, unknown>) => Promise<PublicationResult>,
  shouldStop: () => boolean,
  seen: () => void,
  log: Logger,
  inbox: ChatDatabase['webimInbox'],
  accountId: string,
  options?: { onRealtimeHealth?: (healthy: boolean) => void },
): Promise<void> {
  let finished = false;
  const stopped = () => finished || shouldStop();
  const drain = (async () => {
    while (!stopped()) {
      if (governor.shouldPauseBackgroundWork()) {
        await sleepInterruptibly(250, stopped);
        continue;
      }
      try {
        const row = await inbox.next(accountId);
        if (!row) {
          await sleepInterruptibly(250, stopped);
          continue;
        }
        try {
          const outcome = await apply(row.groupId, row.payload);
          if (outcome === 'target-missing') {
            await inbox.defer(accountId, row.id, row.attempts, true, row.targetMisses);
            // A valid exact read with no target has its own retry deadline.
            // Failure of the optional first latest-page sweep is not another
            // failed attempt at that target.
            if (!row.targetMisses)
              try {
                if (!scheduler.has(row.groupId)) await scheduler.refreshGroups();
                await scheduler.trigger(row.groupId, 'realtime-hint');
              } catch (error) {
                governor.recordError('latest', error, true);
                log.warn('Latest sweep failed; exact target remains scheduled');
              }
            continue;
          }
          if (outcome === 'refresh') {
            if (!scheduler.has(row.groupId)) await scheduler.refreshGroups();
            await scheduler.trigger(row.groupId, 'realtime-hint');
          }
        } catch (error) {
          if (stopped()) break;
          governor.recordError('latest', error, true);
          const held = await inbox.defer(accountId, row.id, row.attempts, false, row.targetMisses);
          if (held)
            log.error(
              { inboxId: row.id, attempts: row.attempts + 1 },
              'WebIM event held for operator replay',
            );
          else log.warn({ attempt: row.attempts + 1 }, 'WebIM event deferred in PostgreSQL');
          await sleepInterruptibly(50, stopped);
          continue;
        }
        await inbox.acknowledge(accountId, row.id);
      } catch {
        if (!stopped()) log.warn('WebIM inbox temporarily unavailable');
        await sleepInterruptibly(1000, stopped);
      }
    }
  })();
  let failures = 0;
  let wasConnected = false;
  let gapPendingAfterDisconnect = false;
  try {
    while (!stopped()) {
      if (governor.shouldPauseBackgroundWork()) {
        await sleepInterruptibly(250, stopped);
        continue;
      }
      try {
        const packet = await session.next();
        if (stopped()) break;
        const events: Record<string, unknown>[] = [];
        for (const event of packet.events || []) {
          if (!isRecord(event) || !isRecord(event.info)) continue;
          events.push({ type: event.type, sub_type: event.sub_type, info: event.info });
        }
        // If PG is unavailable, retain this single size-limited packet until
        // its commit. Handler failures never stop the socket from reading.
        while (events.length && !stopped()) {
          try {
            if (await inbox.stage(accountId, events)) seen();
            break;
          } catch {
            log.warn('WebIM packet awaiting durable storage');
            await sleepInterruptibly(1000, stopped);
          }
        }
        if (packet.connected) {
          options?.onRealtimeHealth?.(true);
          await scheduler.triggerAll(
            'webim-connect',
            gapPendingAfterDisconnect ? { captureSession: true } : undefined,
          );
          gapPendingAfterDisconnect = false;
          wasConnected = true;
        }
        if (packet.events) failures = 0;
      } catch (error) {
        if (stopped()) break;
        options?.onRealtimeHealth?.(false);
        if (wasConnected) {
          gapPendingAfterDisconnect = true;
          wasConnected = false;
        }
        governor.recordError('latest', error);
        const delay = Math.min(120000, 3000 * 2 ** Math.min(failures++, 6));
        log.warn({ retryMs: delay }, 'WebIM interrupted; REST reconciliation remains scheduled');
        await sleepInterruptibly(delay, stopped);
      }
    }
  } finally {
    options?.onRealtimeHealth?.(false);
    finished = true;
    await drain;
  }
}
