import { apiErrorSchema, defineRouteContract, type RouteContract } from './common.js';

export const semanticSearchStatusSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'enabled',
    'model',
    'dimensions',
    'eligible',
    'ready',
    'pending',
    'failed',
    'coverage',
    'lastRunAt',
    'lastIndexedCount',
    'lastError',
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

export const getSemanticSearchStatusContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/semantic-search',
  schema: { hide: true, response: { 200: semanticSearchStatusSchema } },
}) satisfies RouteContract;

export const runSemanticSearchIndexContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/semantic-search/run',
  schema: {
    hide: true,
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['indexed', 'status'],
        properties: { indexed: { type: 'integer' }, status: semanticSearchStatusSchema },
      },
      403: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const reindexSemanticSearchContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/semantic-search/reindex',
  schema: {
    hide: true,
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['reset', 'status'],
        properties: { reset: { type: 'integer' }, status: semanticSearchStatusSchema },
      },
      403: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const semanticSearchContracts = [
  getSemanticSearchStatusContract,
  runSemanticSearchIndexContract,
  reindexSemanticSearchContract,
] as const;
