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
    !/^\d+$/.test(String(info.id ?? '')) ||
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
  if (info.media_type !== 0) {
    const hasAsset =
      [info.fids, info.pids, info.pic_infos].some((values) => Array.isArray(values) && values.length > 0) ||
      (isRecord(info.data) && Object.keys(info.data).length > 0) ||
      (isRecord(info.annotations) && Object.keys(info.annotations).length > 0);
    if (!hasAsset) return undefined;
  } else if (!info.content) return undefined;
  return { ...info, id: String(info.id), type };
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
      ? [
          ...new Set(
            (Array.isArray(info.ids) ? info.ids : [info.ids])
              .map(String)
              .filter((v) => /^[1-9]\d{0,29}$/.test(v)),
          ),
        ]
      : [];
  let message = pushMessage(data);
  const fromPush = Boolean(message && message.type !== 344);
  if (!message && !recalled.length && /^[1-9]\d{0,29}$/.test(id)) {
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
      { pushOnly: true, insertOnly: fromPush },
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
): Promise<void> {
  const retries: Array<{ event: Record<string, unknown>; groupId: string; attempt: number; due: number }> =
    [];
  let finished = false;
  const stopped = () => finished || shouldStop();
  async function handle(gid: string, event: Record<string, unknown>, attempt: number) {
    if (!scheduler.has(gid) || stopped()) return;
    try {
      if (!(await apply(gid, event))) await scheduler.trigger(gid, 'realtime-hint');
    } catch (error) {
      if (stopped()) return;
      governor.recordError('latest', error);
      const delay = Math.min(60000, 1000 * 2 ** Math.min(attempt, 6));
      retries.push({ event, groupId: gid, attempt: attempt + 1, due: Date.now() + delay });
      log.warn({ retryMs: delay }, 'WebIM event handling failed; scheduled replay');
    }
  }
  // Keep retries moving even when next() is waiting on a silent socket. Apply
  // backpressure at a packet boundary; each packet is size-limited by Go.
  const retryDone = (async () => {
    while (!stopped()) {
      const i = retries.findIndex((r) => r.due <= Date.now());
      if (i < 0 || governor.shouldPauseBackgroundWork()) {
        await sleepInterruptibly(250, stopped);
        continue;
      }
      const [r] = retries.splice(i, 1);
      await handle(r.groupId, r.event, r.attempt);
    }
  })();
  let failures = 0;
  try {
    while (!stopped()) {
      if (governor.shouldPauseBackgroundWork() || retries.length >= 256) {
        await sleepInterruptibly(250, stopped);
        continue;
      }
      try {
        const packet = await session.next();
        if (stopped()) break;
        for (const event of packet.events || []) {
          if (stopped()) break;
          if (!isRecord(event) || !isRecord(event.info)) continue;
          const gid = String(event.info.gid ?? '');
          if (!scheduler.has(gid)) continue;
          seen();
          await handle(gid, event, 0);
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
    await retryDone;
  }
}
