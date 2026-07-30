import type { FastifyInstance } from 'fastify';
import { registerContractRoute } from '../contracts/common.js';
import type { ViewerContext } from '../context.js';
import { isAdministrator, requirePrincipal } from '../user-auth.js';
import {
  getSemanticSearchStatusContract,
  reindexSemanticSearchContract,
  runSemanticSearchIndexContract,
} from '../contracts/semantic-search.js';

export function registerSemanticSearchRoutes(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute(app, getSemanticSearchStatusContract, {}, async (request) => context.semanticSearch.status(requirePrincipal(request).userId));

  registerContractRoute(app, runSemanticSearchIndexContract, {}, async (request, reply) => {
    if (!isAdministrator(request)) {
      return reply.code(403).send({ code: 'ADMINISTRATOR_REQUIRED', error: 'Administrator role is required' });
    }
    const indexed = await context.semanticSearch.runIndexBatch();
    return { indexed, status: await context.semanticSearch.status(requirePrincipal(request).userId) };
  });

  registerContractRoute(app, reindexSemanticSearchContract, {}, async (request, reply) => {
    if (!isAdministrator(request)) {
      return reply.code(403).send({ code: 'ADMINISTRATOR_REQUIRED', error: 'Administrator role is required' });
    }
    const reset = await context.semanticSearch.resetIndex();
    return { reset, status: await context.semanticSearch.status(requirePrincipal(request).userId) };
  });
}
