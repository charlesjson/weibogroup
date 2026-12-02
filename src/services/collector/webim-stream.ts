import { isMessageId } from '../../utils/message-id.js';
import { extractAssets } from '../../weibo/normalizer.js';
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
    if (!extractAssets(String(info.gid), message.id, message, false).length) return undefined;
  } else if (!info.content) return undefined;
  return message;
}

export async function persistPublication(
  db: ChatDatabase,
  publisher: EventPublisher,
  gateway: WeiboGateway,
  group: ResolvedGroup,
  fidQueue: FidWorkQueue | undefined,
  data: Record<string, unknown>,
): Promise<boolean> {
  const info = data.info;
  if (!isRecord(info)) return false;
  const id = String(info.id ?? '');
  const recalled =
    Number(data.sub_type ?? info.type) === 331
      ? [...new Set((Array.isArray(info.ids) ? info.ids : [info.ids]).filter(isMessageId).map(String))]
      : [];
  let message = pushMessage(data);
  const fromPush = Boolean(message && message.type !== 344);
  if (!message && !recalled.length && isMessageId(info.id)) {
    // A delayed hint can already be older than the latest page. Read across
    // its exact MID, retaining only the matching row and no range coverage.
    const page = await gateway.queryMessages(group.id, (BigInt(id) + 1n).toString(), 2);
    message = page.messages?.find((m) => String(m.id ?? m.mid) === id);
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
        recallPlaceholder: message?.type === 344 && Number(data.sub_type) === 331,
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
  return Boolean(message || recalled.length);
}

export async function consumePush(
  session: GoSession,
  scheduler: LatestScheduler,
  governor: AccountSessionGovernor,
  apply: (groupId: string, event: Record<string, unknown>) => Promise<boolean>,
  shouldStop: () => boolean,
  seen: () => void,
  log: Logger,
  inbox: ChatDatabase['webimInbox'],
  accountId: string,
): Promise<void> {
  let finished = false;
  const stopped = () => finished || shouldStop();
  const drain = (async () => {
    let previous = '';
    while (!stopped()) {
      if (governor.shouldPauseBackgroundWork()) {
        await sleepInterruptibly(250, stopped);
        continue;
      }
      try {
        const row = await inbox.next(accountId, previous);
        if (!row) {
          await sleepInterruptibly(250, stopped);
          continue;
        }
        previous = row.groupId;
        try {
          if (!(await apply(row.groupId, row.payload))) {
            if (!scheduler.has(row.groupId)) await scheduler.refreshGroups();
            await scheduler.trigger(row.groupId, 'realtime-hint');
          }
        } catch (error) {
          if (stopped()) break;
          governor.recordError('latest', error, true);
          const held = await inbox.defer(accountId, row.id, row.attempts);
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
        if (packet.connected) await scheduler.triggerAll('webim-connect');
        if (packet.events) failures = 0;
      } catch (error) {
        if (stopped()) break;
        governor.recordError('latest', error);
        const delay = Math.min(120000, 3000 * 2 ** Math.min(failures++, 6));
        log.warn({ retryMs: delay }, 'WebIM interrupted; REST reconciliation remains scheduled');
        await sleepInterruptibly(delay, stopped);
      }
    }
  } finally {
    finished = true;
    await drain;
  }
}
