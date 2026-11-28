import type { FastifyInstance } from 'fastify';
import type { RealtimeEvent } from '../../types.js';
import type { ViewerContext } from '../context.js';
import type { QueryRouteBoundary } from '../contracts/v1/routes.js';
import { registerAccountsQueryRoutes } from './query-accounts.js';
import { registerUnreadMessagesRoute } from './unread-messages.js';
import { registerMessagePartRoute } from './message-part.js';
import { registerMessagesQueryRoutes } from './query-messages.js';
import { registerSendQueryRoutes } from './query-send.js';
import { registerAnalyticsQueryRoutes } from './query-analytics.js';

/** Shared entry point for Viewer and OpenAPI routes; keep registration order stable. */
export function registerQueryRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (payload: RealtimeEvent | { type: 'ready' }) => void,
  boundary: QueryRouteBoundary,
): void {
  registerAccountsQueryRoutes(app, context, boundary);
  registerMessagesQueryRoutes(app, context, boundary);
  if (boundary === 'external') {
    registerMessagePartRoute(app, context);
    registerUnreadMessagesRoute(app, context);
  }
  registerSendQueryRoutes(app, context, boundary, broadcast);
  registerAnalyticsQueryRoutes(app, context, boundary);
}
