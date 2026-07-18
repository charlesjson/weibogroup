import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';

const semanticSearchStatusSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'enabled', 'model', 'dimensions', 'eligible', 'ready', 'pending', 'failed',
    'coverage', 'lastRunAt', 'lastIndexedCount', 'lastError',
  ],
  properties: {
    enabled: { type: 'boolean' },
    model: { type: 'string' },
    dimensions: { type: 'integer' },
    eligible: { type: 'integer' },
    ready: { type: 'integer' },
    pending: { type: 'integer' },
    failed: { type: 'integer' },
    coverage: { type: 'number', minimum: 0, maximum: 1 },
    lastRunAt: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    lastIndexedCount: { type: 'integer' },
    lastError: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
} as const;

export function registerSemanticSearchRoutes(app: FastifyInstance, context: ViewerContext): void {
  app.get('/api/admin/semantic-search', {
    schema: { hide: true, response: { 200: semanticSearchStatusSchema } },
  }, async () => context.semanticSearch.status());

  app.post('/api/admin/semantic-search/run', {
    schema: {
      hide: true,
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['indexed', 'status'],
          properties: { indexed: { type: 'integer' }, status: semanticSearchStatusSchema },
        },
      },
    },
  }, async () => {
    const indexed = await context.semanticSearch.runIndexBatch();
    return { indexed, status: await context.semanticSearch.status() };
  });

  app.post('/api/admin/semantic-search/reindex', {
    schema: {
      hide: true,
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['reset', 'status'],
          properties: { reset: { type: 'integer' }, status: semanticSearchStatusSchema },
        },
      },
    },
  }, async () => {
    const reset = await context.semanticSearch.resetIndex();
    return { reset, status: await context.semanticSearch.status() };
  });
}
