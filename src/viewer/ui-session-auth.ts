import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import { hasValidAdminSession } from './session-auth.js';

function isUiSessionRoute(url: string): boolean {
  return url.startsWith('/api/ui/') || url === '/ws' || url.startsWith('/ws?');
}

export function registerUiSessionAuthHook(app: FastifyInstance, config: AppConfig): void {
  app.addHook('onRequest', async (request, reply) => {
    if (!isUiSessionRoute(request.url)) return;
    if (!config.adminToken) {
      return reply.code(503).send({
        code: 'UI_SESSION_UNAVAILABLE',
        error: 'ADMIN_TOKEN is not configured',
      });
    }
    if (hasValidAdminSession(request.headers.cookie, config.adminToken)) return;
    return reply.code(401).send({
      code: 'UI_SESSION_REQUIRED',
      error: 'A signed browser session is required',
    });
  });
}
