import type { WebSocket } from 'ws';
import { createEventSubscriber, type GroupUpdateEvent } from '../../event-bus.js';
import type { ViewerContext } from '../context.js';

export function sendSocket(ws: WebSocket, body: unknown): void {
  if (ws.readyState !== 1) return;
  ws.send(JSON.stringify(body));
}

export function createRealtimeBroadcaster(context: ViewerContext): {
  broadcast(payload: GroupUpdateEvent | { type: 'ready' }): void;
  registerConnection(socket: WebSocket): void;
  startPollingFallback(): NodeJS.Timeout;
  startSubscriber(): Promise<{ available: boolean; close(): Promise<void> }>;
} {
  const realtimeStateCache = new Map<string, string>();

  function broadcast(payload: GroupUpdateEvent | { type: 'ready' }): void {
    for (const ws of context.websocketClients) sendSocket(ws, payload);
  }

  function registerConnection(socket: WebSocket): void {
    context.websocketClients.add(socket);
    sendSocket(socket, { type: 'ready' });
    socket.on('close', () => {
      context.websocketClients.delete(socket);
    });
  }

  function refreshRealtimeStates(): void {
    const nextSeen = new Set<string>();
    for (const row of context.db.listGroupRealtimeStates()) {
      const key = `${row.accountId}:${row.groupId}`;
      const signature = `${row.newestMessageId ?? ''}|${row.lastMessageTime ?? ''}|${row.messageCount ?? 0}`;
      nextSeen.add(key);
      const previous = realtimeStateCache.get(key);
      if (previous === signature) continue;
      realtimeStateCache.set(key, signature);
      if (previous == null) continue;
      broadcast({
        type: 'group-updated',
        accountId: row.accountId,
        groupId: row.groupId,
        newestMessageId: row.newestMessageId,
        lastMessageTime: row.lastMessageTime,
        source: 'db-poll',
      });
    }

    for (const key of [...realtimeStateCache.keys()]) {
      if (!nextSeen.has(key)) realtimeStateCache.delete(key);
    }
  }

  return {
    broadcast,
    registerConnection,
    startPollingFallback(): NodeJS.Timeout {
      refreshRealtimeStates();
      return setInterval(refreshRealtimeStates, 2000);
    },
    async startSubscriber() {
      return createEventSubscriber(context.config, (event) => {
        broadcast(event);
      }, (message) => console.log(`[viewer] ${message}`));
    },
  };
}
