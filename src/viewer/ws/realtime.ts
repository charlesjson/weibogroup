import type { WebSocket } from 'ws';
import { createEventSubscriber, type RealtimeEvent } from '../../event-bus.js';
import { rootLogger } from '../../logger.js';
import type { ViewerContext } from '../context.js';

export function sendSocket(ws: WebSocket, body: unknown): void {
  if (ws.readyState !== 1) return;
  ws.send(JSON.stringify(body));
}

export function createRealtimeBroadcaster(context: ViewerContext): {
  broadcast(payload: RealtimeEvent | { type: 'ready' }): void;
  registerConnection(socket: WebSocket, identity: { ownerUserId: string; sessionTokenHash: string }): void;
  startPollingFallback(intervalMs?: number): NodeJS.Timeout;
  startSubscriber(): Promise<{ available: boolean; close(): Promise<void> }>;
} {
  const realtimeStateCache = new Map<string, string>();
  const quoteRevisionCache = new Map<string, number>();
  let lastHistoryJobUpdatedAt = 0;
  const accountLastHeartbeat = new Map<string, number>(); // accountId → ms timestamp
  const socketIdentities = new WeakMap<WebSocket, { ownerUserId: string; sessionTokenHash: string }>();
  const ACCOUNT_OFFLINE_MS = 90_000;

  async function deliverToActiveSessions(
    payload: RealtimeEvent | { type: 'ready' },
    ownerUserId?: string,
  ): Promise<void> {
    const sockets = [...context.websocketClients].filter((socket) => {
      const identity = socketIdentities.get(socket);
      return identity && (!ownerUserId || identity.ownerUserId === ownerUserId);
    });
    const activeHashes = await context.db.auth.activeSessionTokenHashes(
      sockets.flatMap((socket) => {
        const hash = socketIdentities.get(socket)?.sessionTokenHash;
        return hash ? [hash] : [];
      }),
      Math.floor(Date.now() / 1000),
    );
    for (const socket of sockets) {
      const hash = socketIdentities.get(socket)?.sessionTokenHash;
      if (!hash || !activeHashes.has(hash)) {
        context.websocketClients.delete(socket);
        socket.close(1008, 'Session expired');
        continue;
      }
      sendSocket(socket, payload);
    }
  }

  function broadcast(payload: RealtimeEvent | { type: 'ready' }): void {
    if (!('accountId' in payload) || typeof payload.accountId !== 'string') {
      void deliverToActiveSessions(payload).catch((error: unknown) => {
        rootLogger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          'ws session validation failed',
        );
      });
      return;
    }
    // Resolve ownership for every event rather than caching it indefinitely:
    // an archived account may be purged and later registered by another user.
    void context.db.accounts
      .getAccount(payload.accountId)
      .then((account) => {
        const ownerUserId = typeof account?.ownerUserId === 'string' ? account.ownerUserId : undefined;
        if (!ownerUserId) return;
        return deliverToActiveSessions(payload, ownerUserId);
      })
      .catch((error: unknown) => {
        rootLogger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          'ws event owner lookup failed',
        );
      });
  }

  function registerConnection(
    socket: WebSocket,
    identity: { ownerUserId: string; sessionTokenHash: string },
  ): void {
    context.websocketClients.add(socket);
    socketIdentities.set(socket, identity);
    sendSocket(socket, { type: 'ready' });
    rootLogger.info({ clients: context.websocketClients.size }, 'ws client connected');
    socket.on('close', () => {
      context.websocketClients.delete(socket);
      rootLogger.info({ clients: context.websocketClients.size }, 'ws client disconnected');
    });
    socket.on('error', (err) => {
      rootLogger.warn({ err: err instanceof Error ? err.message : String(err) }, 'ws client error');
      context.websocketClients.delete(socket);
    });
  }

  async function refreshRealtimeStates(): Promise<void> {
    const nextSeen = new Set<string>();
    for (const row of await context.db.groups.listGroupRealtimeStates()) {
      const key = `${row.accountId}:${row.groupId}`;
      const quoteRevision = row.quoteRevision ?? 0;
      const signature = `${row.newestMessageId ?? ''}|${row.lastMessageTime ?? ''}|${row.messageCount ?? 0}|${quoteRevision}`;
      nextSeen.add(key);
      const previous = realtimeStateCache.get(key);
      const quotesChanged = quoteRevisionCache.has(key) && quoteRevisionCache.get(key) !== quoteRevision;
      quoteRevisionCache.set(key, quoteRevision);
      if (previous === signature) continue;
      realtimeStateCache.set(key, signature);
      if (previous == null) continue;
      broadcast({
        type: 'group-updated',
        accountId: row.accountId,
        groupId: row.groupId,
        newestMessageId: row.newestMessageId,
        lastMessageTime: row.lastMessageTime,
        source: quotesChanged ? 'quote-repair' : 'db-poll',
      });
    }

    for (const key of [...realtimeStateCache.keys()]) {
      if (!nextSeen.has(key)) {
        realtimeStateCache.delete(key);
        quoteRevisionCache.delete(key);
      }
    }
  }

  async function refreshHistoryJobs(): Promise<void> {
    const jobs = await context.db.groups.listRecentHistoryJobs(lastHistoryJobUpdatedAt);
    for (const job of jobs) {
      lastHistoryJobUpdatedAt = Math.max(lastHistoryJobUpdatedAt, job.updatedAt);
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
  }

  return {
    broadcast,
    registerConnection,
    // DB reconcile loop. Runs *always* (F5): when Redis is up it is a low-rate
    // safety net so a mid-run Redis drop cannot freeze realtime updates or the
    // account-offline watchdog; without Redis it is the primary update path.
    // State-signature caching keeps re-broadcasts cheap and mostly deduplicated.
    startPollingFallback(intervalMs = 2000): NodeJS.Timeout {
      let refreshing = false;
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
        const now = Date.now();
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
