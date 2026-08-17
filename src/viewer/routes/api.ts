import type { FastifyInstance } from 'fastify';
import fastifyMultipart from '@fastify/multipart';
import type { RealtimeEvent } from '../../types.js';
import type { ViewerContext } from '../context.js';
import { registerAccountRoutes } from './accounts.js';
import { registerAdminRoutes } from './admin.js';
import { registerAssetRoutes } from './assets.js';
import { registerEmojiRoutes } from './emojis.js';
import { registerCrawlerStatusRoutes } from './crawler-status.js';
import { registerHistoryRoutes } from './history.js';
import { registerOnboardingRoutes } from './onboarding.js';
import { registerNotifyRoutes } from './notify.js';
import { registerQueryRoutes } from './v1.js';
import { registerApiTokenRoutes } from './api-tokens.js';
import { registerApiTokenAuthHook } from '../api-token-auth.js';
import { registerUserSessionAuthHook } from '../user-auth.js';
import { registerAuthRoutes } from './auth.js';
import { registerSemanticSearchRoutes } from './semantic-search.js';
import { registerApplicationUserRoutes } from './application-users.js';
import { registerAiRoutes } from './ai.js';
import { registerLlmSettingsRoutes } from './llm-settings.js';
import { registerMarketDataRoutes } from './market-data.js';
import { rootLogger } from '../../logger.js';
import { isRecord } from '../../utils/helpers.js';

export async function registerApiRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (payload: RealtimeEvent | { type: 'ready' }) => void,
): Promise<void> {
  await app.register(fastifyMultipart, {
    limits: { files: 1, fields: 0, parts: 1, fileSize: 500 * 1024 * 1024 },
    throwFileSizeLimit: true,
  });
  app.setErrorHandler((error, request, reply) => {
    const errorRecord = isRecord(error) ? error : undefined;
    if (errorRecord && 'validation' in errorRecord) {
      const message = error instanceof Error ? error.message : 'Request validation failed';
      return reply.code(400).send({ code: 'INVALID_REQUEST', error: message });
    }
    if (request.url.startsWith('/api/')) {
      const statusCode = typeof errorRecord?.statusCode === 'number' ? errorRecord.statusCode : 500;
      if (statusCode >= 400 && statusCode < 500) {
        return reply.code(statusCode).send({
          code: typeof errorRecord?.code === 'string' ? errorRecord.code : 'REQUEST_FAILED',
          error: error instanceof Error ? error.message : 'Request failed',
        });
      }
      rootLogger.error({
        err: error,
        method: request.method,
        route: request.routeOptions.url,
      }, 'API request failed');
      return reply.code(500).send({ code: 'INTERNAL_ERROR', error: 'Internal server error' });
    }
    return reply.send(error);
  });
  registerUserSessionAuthHook(app, context.db);
  registerApiTokenAuthHook(app, { db: context.db });
  registerAuthRoutes(app, context);
  registerApplicationUserRoutes(app, context);
  registerAiRoutes(app, context);
  registerLlmSettingsRoutes(app, context);
  registerMarketDataRoutes(app, context);
  registerApiTokenRoutes(app, context);
  registerSemanticSearchRoutes(app, context);
  registerCrawlerStatusRoutes(app, context);
  registerAccountRoutes(app, context);
  registerOnboardingRoutes(app, context);
  registerHistoryRoutes(app, context, broadcast);
  registerAssetRoutes(app, context);
  registerEmojiRoutes(app, context);
  registerAdminRoutes(app, context);
  registerNotifyRoutes(app, context);
  registerQueryRoutes(app, context, broadcast, 'external');
  await app.register(async (uiApp) => {
    uiApp.addHook('onRoute', (routeOptions) => {
      routeOptions.schema = { ...(routeOptions.schema ?? {}), hide: true };
    });
    registerQueryRoutes(uiApp, context, broadcast, 'browser');
  });
}
