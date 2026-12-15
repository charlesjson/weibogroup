import type { WebSocket } from 'ws';
import { createEventSubscriber, type RealtimeEvent } from '../../event-bus.js';
import type {
  ApiMessage,
  GroupUpdateEvent,
  GroupWindowEvent,
  TaskUpdateEvent,
  TaskUpdateStage,
} from '../../types.js';
import { compactMessages } from '../../utils/helpers.js';
import { messageSchema } from '../contracts/v1/resources.js';
import { rootLogger } from '../../logger.js';
import type { ViewerContext } from '../context.js';

type SocketIdentity = { ownerUserId: string } & ({ sessionTokenHash: string } | { tokenId: number });
export interface LiveSubscription {
  accountId?: string;
  groupId?: string;
  jobs?: boolean;
}
type SocketEvent = RealtimeEvent | { type: 'ready' };

export function sendSocket(ws: WebSocket, body: unknown): void {
  if (ws.readyState !== 1) return;
  if (ws.bufferedAmount > 1024 * 1024) {
    ws.close(1013, 'Reconnect to catch up');
    return;
  }
  ws.send(JSON.stringify(body));
}

export function createRealtimeBroadcaster(context: ViewerContext): {
  broadcast(payload: SocketEvent): Promise<void>;
  registerConnection(socket: WebSocket, identity: SocketIdentity, live?: LiveSubscription): void;
  startTaskUpdates(): NodeJS.Timeout;
  notifyTask(owner: string, event: TaskUpdateEvent): Promise<void>;
  startPollingFallback(intervalMs?: number): NodeJS.Timeout;
  startSubscriber(): Promise<{ available: boolean; close(): Promise<void> }>;
} {
  const realtimeStateCache = new Map<string, string>();
  const quoteRevisionCache = new Map<string, number>();
  let hasGroupSnapshot: boolean = false;
  let lastHistoryJobUpdatedAt: number = 0;
  let historySignatures = new Map<number, string>();
  const accountLastHeartbeat = new Map<string, number>(); // accountId → ms timestamp
  const socketIdentities = new WeakMap<WebSocket, SocketIdentity>();
  const deliveredTail = new WeakMap<WebSocket, string>();
  const deliveredTaskFingerprints = new WeakMap<WebSocket, Map<string, string>>();
  const MAX_TASK_FINGERPRINTS_PER_SOCKET = 500 satisfies number;
  const ACTIVE_TASK_POLL_INTERVAL_MS = 400 satisfies number;
  const IDLE_TASK_POLL_TICKS = 5 satisfies number; // 5 * 400ms = 2000ms idle cadence
  let serializeWindow: ((rows: unknown) => string) | undefined;
  const groupDispatches = new Map<
    string,
    {
      pending: Map<string, GroupUpdateEvent>;
      done: Promise<void>;
    }
  >();
  const subscriptions = new Map<WebSocket, LiveSubscription>();
  const ACCOUNT_OFFLINE_MS = 90_000 satisfies number;

  async function deliver<Key>(
    recipients: Map<WebSocket, Key>,
    activeKeys: Promise<Set<Key>>,
    payload: SocketEvent | GroupWindowEvent | TaskUpdateEvent,
  ): Promise<void> {
    const active: Set<Key> = await activeKeys;
    for (const [socket, key] of recipients) {
      if (!active.has(key)) {
        context.websocketClients.delete(socket);
        socket.close(1008, 'Credential no longer active');
        continue;
      }
      if (context.websocketClients.has(socket)) sendSocket(socket, payload);
    }
  }

  function deliverSessions(
    targets: Map<WebSocket, string>,
    payload: SocketEvent | GroupWindowEvent | TaskUpdateEvent,
  ): Promise<void> {
    return deliver(
      targets,
      context.db.auth.activeSessionTokenHashes([...targets.values()], Math.floor(Date.now() / 1000)),
      payload,
    );
  }

  async function groupUpdate(payload: GroupUpdateEvent, owner: string, sockets: Map<WebSocket, string>) {
    const summarySockets = new Map<WebSocket, string>();
    const windowSockets = new Map<WebSocket, string>();
    for (const [socket, key] of sockets) {
      const sub: LiveSubscription = subscriptions.get(socket)!;
      const target: Map<WebSocket, string> =
        sub.accountId === payload.accountId && sub.groupId === payload.groupId
          ? windowSockets
          : summarySockets;
      target.set(socket, key);
    }
    const [state]: Awaited<ReturnType<typeof context.db.groups.listGroupRealtimeStates>> =
      await context.db.groups.listGroupRealtimeStates(payload.accountId, payload.groupId);
    const read: Awaited<ReturnType<typeof context.db.groups.readState>> = await context.db.groups.readState(
      owner,
      payload.accountId,
      payload.groupId,
    );
    if (!read) return;
    const summary: GroupWindowEvent = {
      ...payload,
      ...read,
      messageCount: state?.messageCount,
      newestMessageId: state?.newestMessageId ?? payload.newestMessageId,
      lastMessageTime: state?.lastMessageTime ?? payload.lastMessageTime,
    };
    if (summarySockets.size) await deliverSessions(summarySockets, summary);
    if (!windowSockets.size) return;
    const previous: Set<string | undefined> = new Set(
      [...windowSockets.keys()].map((socket) => deliveredTail.get(socket)),
    );
    const last: string | undefined = previous.size === 1 ? previous.values().next().value : undefined;
    // A shared cursor lets one query serve all tabs following the same group.
    // A new subscriber or an edit to existing messages needs an overlapping window.
    const afterMessageId: string | undefined =
      last &&
      state?.newestMessageId !== last &&
      payload.source !== 'quote-repair' &&
      payload.source !== 'viewer-recall'
        ? last
        : undefined;
    const rows: Record<string, unknown>[] = await context.db.messages.messageWindow({
      accountId: payload.accountId,
      groupId: payload.groupId,
      ownerUserId: owner,
      afterMessageId,
      limit: 21,
    });
    if ((!afterMessageId || rows.length > 0) && !(afterMessageId && rows.length > 20)) {
      const previousMessageId: string | null =
        afterMessageId ?? (rows.length === 21 ? String(rows.shift()!.messageId) : null);
      serializeWindow ??= context.app.serializerCompiler!({
        schema: { type: 'array', items: messageSchema },
        method: 'GET',
        url: '/ws',
        httpStatus: '200',
      });
      const body: string = serializeWindow(compactMessages(rows));
      if (Buffer.byteLength(body) <= 256 * 1024) {
        summary.window = { previousMessageId, messages: JSON.parse(body) as ApiMessage[] };
      }
    }
    const tail: string | undefined = summary.window?.messages.at(-1)?.messageId ?? state?.newestMessageId;
    if (tail) for (const socket of windowSockets.keys()) deliveredTail.set(socket, tail);
    await deliverSessions(windowSockets, summary);
  }

  function taskEventFingerprint(event: TaskUpdateEvent): string {
    return JSON.stringify([
      event.status,
      event.processedChunks ?? null,
      event.totalChunks ?? null,
      event.stage ?? null,
      event.thinkingDurationMs ?? null,
      event.reasoningContent ?? null,
      event.content ?? null,
    ]);
  }

  function deriveAiTaskStage(row: {
    status: string;
    processedChunks: number;
    totalChunks: number;
    reasoningContent?: string | null;
    content?: string | null;
  }): TaskUpdateStage | undefined {
    if (row.status !== 'running') return undefined;
    if (row.totalChunks > 0 && row.processedChunks < row.totalChunks) return 'mapping';
    if (typeof row.content === 'string' && row.content.length > 0) return 'answering';
    return 'thinking';
  }

  async function notifyTask(owner: string, event: TaskUpdateEvent) {
    const taskKey: string = `${event.task}:${event.id}`;
    const fingerprint: string = taskEventFingerprint(event);
    const targets = new Map<WebSocket, string>();
    for (const [socket, sub] of subscriptions) {
      const identity: SocketIdentity | undefined = socketIdentities.get(socket);
      if (!sub.jobs || identity?.ownerUserId !== owner || !('sessionTokenHash' in identity)) continue;
      const peerMap: Map<string, string> | undefined = deliveredTaskFingerprints.get(socket);
      if (peerMap?.get(taskKey) === fingerprint) continue;
      targets.set(socket, identity.sessionTokenHash);
    }
    if (!targets.size) return;
    const active: Set<string> = await context.db.auth.activeSessionTokenHashes(
      [...targets.values()],
      Math.floor(Date.now() / 1000),
    );
    for (const [socket, key] of targets) {
      if (!active.has(key)) {
        context.websocketClients.delete(socket);
        socket.close(1008, 'Credential no longer active');
        continue;
      }
      if (!context.websocketClients.has(socket)) continue;
      sendSocket(socket, event);
      let peerMap: Map<string, string> | undefined = deliveredTaskFingerprints.get(socket);
      if (!peerMap) {
        peerMap = new Map<string, string>();
        deliveredTaskFingerprints.set(socket, peerMap);
      }
      peerMap.set(taskKey, fingerprint);
      if (peerMap.size > MAX_TASK_FINGERPRINTS_PER_SOCKET) {
        const oldestKey: string | undefined = peerMap.keys().next().value;
        if (oldestKey !== undefined) peerMap.delete(oldestKey);
      }
    }
  }

  context.notifyReadPosition = (owner, accountId, groupId, state) => {
    const targets = new Map<WebSocket, string>();
    for (const socket of subscriptions.keys()) {
      const identity: SocketIdentity | undefined = socketIdentities.get(socket);
      if (identity?.ownerUserId === owner && 'sessionTokenHash' in identity)
        targets.set(socket, identity.sessionTokenHash);
    }
    if (targets.size)
      void deliverSessions(targets, {
        type: 'group-updated',
        accountId,
        groupId,
        source: 'read-position',
        ...state,
      }).catch((err) => rootLogger.warn({ err }, 'read position notification failed'));
  };

  function startTaskUpdates() {
    let since: number = Math.floor(Date.now() / 1000);
    let busy: boolean = false;
    let hasActiveJobs: boolean = false;
    let ticksSincePoll: number = IDLE_TASK_POLL_TICKS;
    const refresh = async (): Promise<void> => {
      if (busy) return;
      const owners = new Set<string>();
      for (const [socket, sub] of subscriptions) {
        const identity: SocketIdentity | undefined = socketIdentities.get(socket);
        if (sub.jobs && identity && 'sessionTokenHash' in identity) owners.add(identity.ownerUserId);
      }
      const now: number = Math.floor(Date.now() / 1000);
      if (!owners.size) {
        since = now;
        hasActiveJobs = false;
        ticksSincePoll = IDLE_TASK_POLL_TICKS;
        return;
      }
      ticksSincePoll += 1;
      if (!hasActiveJobs && ticksSincePoll < IDLE_TASK_POLL_TICKS) return;
      ticksSincePoll = 0;
      busy = true;
      try {
        const rows: Awaited<ReturnType<typeof context.db.aiAnalysisJobs.listRealtimeProgress>> =
          await context.db.aiAnalysisJobs.listRealtimeProgress([...owners], Math.max(0, since - 10));
        let maxUpdatedAt: number = 0;
        let sawActive: boolean = false;
        for (const { ownerUserId, updatedAt, ...row } of rows) {
          if (typeof updatedAt === 'number' && updatedAt > maxUpdatedAt) maxUpdatedAt = updatedAt;
          if (row.status === 'running' || row.status === 'queued') sawActive = true;
          const stage: TaskUpdateStage | undefined = deriveAiTaskStage(row);
          const event: TaskUpdateEvent = {
            type: 'task-updated',
            task: 'ai',
            id: row.id,
            accountId: row.accountId,
            groupId: row.groupId,
            status: row.status,
            processedChunks: row.processedChunks,
            totalChunks: row.totalChunks,
            ...(stage ? { stage } : {}),
            ...(row.reasoningContent !== undefined ? { reasoningContent: row.reasoningContent } : {}),
            ...(row.content !== undefined ? { content: row.content } : {}),
            ...(row.thinkingDurationMs !== undefined
              ? { thinkingDurationMs: row.thinkingDurationMs }
              : {}),
          };
          await notifyTask(ownerUserId, event);
        }
        hasActiveJobs = sawActive;
        since = maxUpdatedAt > 0 ? Math.min(now, maxUpdatedAt) : now;
      } catch (err: unknown) {
        rootLogger.warn({ err }, 'AI progress refresh failed');
      } finally {
        busy = false;
      }
    };
    return setInterval(() => void refresh(), ACTIVE_TASK_POLL_INTERVAL_MS);
  }

  async function dispatch(payload: SocketEvent): Promise<void> {
    if (!context.websocketClients.size) return;
    // Resolve current ownership on every event, including after account re-registration.
    let ownerUserId: string | undefined;
    if (payload.type !== 'ready') {
      const account: Record<string, unknown> | undefined = await context.db.accounts.getAccount(
        payload.accountId,
      );
      if (typeof account?.ownerUserId !== 'string' || !account.ownerUserId) return;
      ownerUserId = account.ownerUserId;
    }

    const sessions = new Map<WebSocket, string>();
    const tokens = new Map<WebSocket, number>();
    const liveSessions = new Map<WebSocket, string>();
    for (const socket of context.websocketClients) {
      const identity: SocketIdentity | undefined = socketIdentities.get(socket);
      if (!identity || (ownerUserId && identity.ownerUserId !== ownerUserId)) continue;
      if ('sessionTokenHash' in identity) {
        const targets: Map<WebSocket, string> =
          subscriptions.has(socket) && payload.type === 'group-updated' ? liveSessions : sessions;
        targets.set(socket, identity.sessionTokenHash);
      } else if (payload.type === 'group-updated') tokens.set(socket, identity.tokenId);
    }
    const deliveries: Promise<void>[] = [];
    if (liveSessions.size && ownerUserId && payload.type === 'group-updated')
      deliveries.push(groupUpdate(payload, ownerUserId, liveSessions));
    if (sessions.size) {
      deliveries.push(deliverSessions(sessions, payload));
    }
    if (tokens.size && ownerUserId && payload.type === 'group-updated') {
      const active: Promise<Set<number>> = context.db.apiTokens.activeReadTokenIds(ownerUserId, [
        ...tokens.values(),
      ]);
      const { type, accountId, groupId, newestMessageId, lastMessageTime, source }: GroupUpdateEvent =
        payload;
      deliveries.push(
        deliver(tokens, active, { type, accountId, groupId, newestMessageId, lastMessageTime, source }),
      );
    }
    await Promise.all(deliveries);
  }

  async function safelyDispatch(payload: SocketEvent): Promise<void> {
    try {
      await dispatch(payload);
    } catch (err: unknown) {
      rootLogger.warn({ err }, 'ws event delivery failed');
    }
  }

  function broadcast(payload: SocketEvent): Promise<void> {
    if (payload.type !== 'group-updated') return safelyDispatch(payload);
    const key: string = JSON.stringify([payload.accountId, payload.groupId]);
    const running: ReturnType<typeof groupDispatches.get> = groupDispatches.get(key);
    if (running) {
      // One pending refresh per kind covers a burst without dropping quote or history updates.
      const kind: string = ['history-job', 'quote-repair', 'viewer-recall'].includes(payload.source ?? '')
        ? payload.source!
        : 'messages';
      running.pending.set(kind, payload);
      return running.done;
    }
    const pending = new Map<string, GroupUpdateEvent>();
    const done: Promise<void> = (async () => {
      try {
        await safelyDispatch(payload);
        for (const [kind, next] of pending) {
          pending.delete(kind);
          await safelyDispatch(next);
        }
      } finally {
        groupDispatches.delete(key);
      }
    })();
    groupDispatches.set(key, { pending, done });
    return done;
  }

  function registerConnection(socket: WebSocket, identity: SocketIdentity, live?: LiveSubscription): void {
    context.websocketClients.add(socket);
    socketIdentities.set(socket, identity);
    if (live) subscriptions.set(socket, live);
    sendSocket(socket, live ? { type: 'ready', live: true } : { type: 'ready' });
    rootLogger.info({ clients: context.websocketClients.size }, 'ws client connected');

    let alive: boolean = true;
    let heartbeat: NodeJS.Timeout | undefined;
    if (typeof socket.ping === 'function' && typeof socket.terminate === 'function') {
      socket.on('pong', () => {
        alive = true;
      });
      heartbeat = setInterval(() => {
        if (!alive) {
          socket.terminate();
          return;
        }
        alive = false;
        try {
          socket.ping();
        } catch {
          socket.terminate();
        }
      }, 30_000);
      heartbeat.unref?.();
    }

    const cleanup = (): void => {
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      subscriptions.delete(socket);
      context.websocketClients.delete(socket);
    };

    socket.on('close', () => {
      cleanup();
      rootLogger.info({ clients: context.websocketClients.size }, 'ws client disconnected');
    });
    socket.on('error', (err) => {
      cleanup();
      rootLogger.warn({ err: err instanceof Error ? err.message : String(err) }, 'ws client error');
    });
  }

  async function refreshRealtimeStates(): Promise<void> {
    const nextSeen = new Set<string>();
    for (const row of await context.db.groups.listGroupRealtimeStates()) {
      const key: string = `${row.accountId}:${row.groupId}`;
      const quoteRevision: number = row.quoteRevision ?? 0;
      const signature: string = `${row.newestMessageId ?? ''}|${row.lastMessageTime ?? ''}|${row.messageCount ?? 0}|${quoteRevision}`;
      nextSeen.add(key);
      const previous: string | undefined = realtimeStateCache.get(key);
      const quotesChanged: boolean =
        quoteRevisionCache.has(key) && quoteRevisionCache.get(key) !== quoteRevision;
      quoteRevisionCache.set(key, quoteRevision);
      if (previous === signature) continue;
      realtimeStateCache.set(key, signature);
      if (!hasGroupSnapshot) continue;
      broadcast({
        type: 'group-updated',
        accountId: row.accountId,
        groupId: row.groupId,
        newestMessageId: row.newestMessageId,
        lastMessageTime: row.lastMessageTime,
        source: quotesChanged ? 'quote-repair' : 'db-poll',
      });
    }

    hasGroupSnapshot = true;
    for (const key of [...realtimeStateCache.keys()]) {
      if (!nextSeen.has(key)) {
        realtimeStateCache.delete(key);
        quoteRevisionCache.delete(key);
      }
    }
  }

  async function refreshHistoryJobs(): Promise<void> {
    const since: number = Math.floor(Date.now() / 1000);
    const jobs: Awaited<ReturnType<typeof context.db.groups.listRecentHistoryJobs>> =
      await context.db.groups.listRecentHistoryJobs(Math.max(0, lastHistoryJobUpdatedAt - 10));
    const seen = new Map<number, string>();
    let maxUpdatedAt: number = 0;
    for (const job of jobs) {
      if (typeof job.updatedAt === 'number' && job.updatedAt > maxUpdatedAt) {
        maxUpdatedAt = job.updatedAt;
      }
      const signature: string = JSON.stringify([
        job.status,
        job.fetchedCount,
        job.savedCount,
        job.exhausted,
        job.cursorMid,
        job.error,
      ]);
      seen.set(job.id, signature);
      if (historySignatures.get(job.id) === signature) continue;
      broadcast({
        type: 'history-job-updated',
        id: job.id,
        accountId: job.accountId,
        groupId: job.groupId,
        status: job.status,
        fetchedCount: job.fetchedCount,
        savedCount: job.savedCount,
        exhausted: job.exhausted,
        cursorMid: job.cursorMid,
        error: job.error,
      });
    }
    historySignatures = seen;
    lastHistoryJobUpdatedAt = maxUpdatedAt > 0 ? Math.min(since, maxUpdatedAt) : since;
  }

  return {
    broadcast,
    registerConnection,
    notifyTask,
    startTaskUpdates,
    // DB reconcile loop. Runs *always* (F5): when Redis is up it is a low-rate
    // safety net so a mid-run Redis drop cannot freeze realtime updates or the
    // account-offline watchdog; without Redis it is the primary update path.
    // State-signature caching keeps re-broadcasts cheap and mostly deduplicated.
    startPollingFallback(intervalMs = 2000): NodeJS.Timeout {
      let refreshing: boolean = false;
      const refresh = async (): Promise<void> => {
        if (refreshing) return;
        refreshing = true;
        try {
          await Promise.all([
            refreshRealtimeStates().catch((err: unknown) => {
              rootLogger.warn({ err }, 'realtime state refresh failed');
            }),
            refreshHistoryJobs().catch((err: unknown) => {
              rootLogger.warn({ err }, 'history job refresh failed');
            }),
          ]);
        } finally {
          refreshing = false;
        }
      };
      lastHistoryJobUpdatedAt = Math.floor(Date.now() / 1000);
      void refresh();
      return setInterval(() => {
        void refresh();
        // Emit offline for accounts whose heartbeat has gone stale.
        const now: number = Date.now();
        for (const [accountId, lastSeen] of accountLastHeartbeat) {
          if (now - lastSeen > ACCOUNT_OFFLINE_MS) {
            accountLastHeartbeat.delete(accountId);
            broadcast({ type: 'account-status', accountId, online: false });
          }
        }
      }, intervalMs);
    },
    async startSubscriber() {
      return createEventSubscriber(
        context.config,
        (event) => {
          if (event.type === 'account-status') {
            if (event.online) accountLastHeartbeat.set(event.accountId, Date.now());
            else accountLastHeartbeat.delete(event.accountId);
          }
          broadcast(event);
        },
        (message) => rootLogger.info({ msg: message }, 'event-bus'),
      );
    },
  };
}
