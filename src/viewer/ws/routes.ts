import { recordApiTokenRequest } from '../api-token-auth.js';
import type { ViewerContext } from '../context.js';
import type { createRealtimeBroadcaster } from './realtime.js';

export function registerRealtimeRoutes(
  { app, db }: ViewerContext,
  realtime: ReturnType<typeof createRealtimeBroadcaster>,
): void {
  app.get('/ws', { websocket: true }, (socket, request) => {
    const principal: typeof request.principal = request.principal;
    if (principal?.credential !== 'session' || !principal.sessionTokenHash) {
      return socket.close(1008, 'Session required');
    }
    const params: URLSearchParams = new URL(request.url, 'http://localhost').searchParams;
    realtime.registerConnection(
      socket,
      {
        ownerUserId: principal.userId,
        sessionTokenHash: principal.sessionTokenHash,
      },
      params.get('live') === '1'
        ? {
            accountId: params.get('accountId') ?? undefined,
            groupId: params.get('groupId') ?? undefined,
            jobs: params.get('jobs') === '1',
          }
        : undefined,
    );
  });

  app.get(
    '/api/v1/chat/ws',
    { websocket: true, config: { apiTokenScope: 'api:read' } },
    (socket, request) => {
      const principal: typeof request.principal = request.principal;
      if (principal?.credential !== 'api-token') return socket.close(1008, 'API token required');
      socket.on('message', () => socket.close(1008, 'Use HTTP to send chat messages'));
      realtime.registerConnection(socket, { ownerUserId: principal.userId, tokenId: principal.tokenId });
      return recordApiTokenRequest(db, request, 101);
    },
  );
}
