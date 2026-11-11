import type { FastifyInstance } from 'fastify';
import { registerContractRoute } from '../contracts/common.js';
import type { ViewerContext } from '../context.js';
import { collectionStatus } from '../services/collection-status.js';
import { requirePrincipal } from '../user-auth.js';
import {
  crawlerStatusContract,
  liveHealthContract,
  readyHealthContract,
} from '../contracts/crawler-status.js';

export function registerCrawlerStatusRoutes(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute(app, liveHealthContract, {}, async () => ({ ok: true }));

  registerContractRoute(app, readyHealthContract, {}, async (_request, reply) => {
    try {
      await context.db.ping();
      return { ok: true };
    } catch {
      return reply.code(503).send({ ok: false, error: 'database unavailable' });
    }
  });

  registerContractRoute(app, crawlerStatusContract, {}, async (request) => {
    return collectionStatus(context, requirePrincipal(request).userId);
  });
}
