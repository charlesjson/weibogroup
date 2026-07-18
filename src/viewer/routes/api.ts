import type { FastifyInstance } from 'fastify';
import type { RealtimeEvent } from '../../types.js';
import type { ViewerContext } from '../context.js';
import { registerAccountRoutes } from './accounts.js';
import { registerAdminRoutes } from './admin.js';
import { registerAssetRoutes } from './assets.js';
import { registerCrawlerStatusRoutes } from './crawler-status.js';
import { registerHistoryRoutes } from './history.js';
import { registerOnboardingRoutes } from './onboarding.js';
import { registerNotifyRoutes } from './notify.js';
import { registerV1Routes } from './v1.js';
import { registerApiTokenRoutes } from './api-tokens.js';
import { registerApiTokenAuthHook } from '../api-token-auth.js';

export async function registerApiRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (payload: RealtimeEvent | { type: 'ready' }) => void,
): Promise<void> {
  app.setErrorHandler((error, _request, reply) => {
    if (typeof error === 'object' && error !== null && 'validation' in error) {
      const message = error instanceof Error ? error.message : 'Request validation failed';
      return reply.code(400).send({ code: 'INVALID_REQUEST', error: message });
    }
    return reply.send(error);
  });
  registerApiTokenAuthHook(app, { db: context.db, required: context.config.apiTokenRequired });
  registerApiTokenRoutes(app, context);
  registerCrawlerStatusRoutes(app, context);
  registerAccountRoutes(app, context);
  registerOnboardingRoutes(app, context);
  registerHistoryRoutes(app, context, broadcast);
  registerAssetRoutes(app, context);
  registerAdminRoutes(app, context);
  registerNotifyRoutes(app, context);
  registerV1Routes(app, context, broadcast);
}
