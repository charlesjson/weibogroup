import type { FastifyInstance } from 'fastify';
import type { RealtimeEvent } from '../../types.js';
import type { ViewerContext } from '../context.js';
import { registerAccountRoutes } from './accounts.js';
import { registerAdminRoutes } from './admin.js';
import { registerAssetRoutes } from './assets.js';
import { registerHistoryRoutes } from './history.js';
import { registerKeywordRoutes } from './keywords.js';
import { registerMessageRoutes } from './messages.js';
import { registerOnboardingRoutes } from './onboarding.js';
import { registerNotifyRoutes } from './notify.js';
import { registerTelegramRoutes } from './telegram.js';
import { registerUserRoutes } from './users.js';
import { registerV1Routes } from './v1.js';

export async function registerApiRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (payload: RealtimeEvent | { type: 'ready' }) => void,
): Promise<void> {
  registerAccountRoutes(app, context);
  registerOnboardingRoutes(app, context);
  registerMessageRoutes(app, context, broadcast);
  registerHistoryRoutes(app, context, broadcast);
  registerAssetRoutes(app, context);
  registerAdminRoutes(app, context);
  registerKeywordRoutes(app, context);
  registerNotifyRoutes(app, context);
  registerTelegramRoutes(app, context);
  registerUserRoutes(app, context);
  registerV1Routes(app, context, broadcast);
}
