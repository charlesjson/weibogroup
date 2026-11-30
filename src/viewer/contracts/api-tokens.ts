import { API_TOKEN_SCOPES, type ApiTokenScope } from '../../api-token.js';
import {
  apiErrorSchema,
  defineRouteContract,
  PG_INTEGER_MAX,
  positiveIntegerIdParamsSchema,
  type RouteContract,
} from './common.js';

export interface CreateApiTokenBody {
  name: string;
  scopes: ApiTokenScope[];
  expiresAt?: number;
}

export interface ApiTokenIdParams {
  id: string;
}

export interface ApiTokenAuditQuery {
  limit?: number;
  offset?: number;
  from?: number;
  to?: number;
  outcome?: 'all' | 'success' | 'error';
}

export const tokenRecordSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'name',
    'prefix',
    'scopes',
    'status',
    'expiresAt',
    'lastUsedAt',
    'revokedAt',
    'requestCount',
    'errorCount',
    'errorRate',
    'averageDurationMs',
    'lastStatusCode',
    'createdAt',
  ],
  properties: {
    id: { type: 'integer' },
    name: { type: 'string' },
    prefix: { type: 'string' },
    scopes: { type: 'array', items: { type: 'string', enum: API_TOKEN_SCOPES } },
    status: { type: 'string', enum: ['active', 'expired', 'revoked'] },
    expiresAt: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    lastUsedAt: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    revokedAt: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    requestCount: { type: 'integer' },
    errorCount: { type: 'integer' },
    errorRate: { type: 'number', minimum: 0, maximum: 1 },
    averageDurationMs: { anyOf: [{ type: 'number' }, { type: 'null' }] },
    lastStatusCode: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    createdAt: { type: 'integer' },
  },
} as const;

export const tokenAuditRecordSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'tokenId', 'requestId', 'method', 'route', 'statusCode', 'durationMs', 'createdAt'],
  properties: {
    id: { type: 'integer' },
    tokenId: { type: 'integer' },
    requestId: { type: 'string' },
    method: { type: 'string' },
    route: { type: 'string' },
    operationId: { type: 'string' },
    accountId: { type: 'string' },
    groupId: { type: 'string' },
    statusCode: { type: 'integer' },
    durationMs: { type: 'integer' },
    errorCode: { type: 'string' },
    createdAt: { type: 'integer' },
  },
} as const;

export const createApiTokenContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/api-tokens',
  schema: {
    hide: true,
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'scopes'],
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 100 },
        scopes: {
          type: 'array',
          minItems: 1,
          uniqueItems: true,
          items: { type: 'string', enum: API_TOKEN_SCOPES },
        },
        expiresAt: {
          type: 'integer',
          minimum: 1,
          maximum: PG_INTEGER_MAX,
          description: 'Optional expiration as Unix epoch seconds (not milliseconds)',
        },
      },
    },
    response: {
      201: {
        type: 'object',
        additionalProperties: false,
        required: ['token', 'record'],
        properties: { token: { type: 'string' }, record: tokenRecordSchema },
      },
      400: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const listApiTokensContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/api-tokens',
  schema: {
    hide: true,
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['tokens'],
        properties: { tokens: { type: 'array', items: tokenRecordSchema } },
      },
    },
  },
}) satisfies RouteContract;

export const getApiTokenAuditContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/api-tokens/:id/audit',
  schema: {
    hide: true,
    params: positiveIntegerIdParamsSchema,
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        offset: { type: 'integer', minimum: 0, maximum: PG_INTEGER_MAX, default: 0 },
        from: { type: 'integer', minimum: 0, maximum: PG_INTEGER_MAX },
        to: { type: 'integer', minimum: 0, maximum: PG_INTEGER_MAX },
        outcome: { type: 'string', enum: ['all', 'success', 'error'], default: 'all' },
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['token', 'logs', 'total'],
        properties: {
          token: tokenRecordSchema,
          logs: { type: 'array', items: tokenAuditRecordSchema },
          total: { type: 'integer' },
        },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const revokeApiTokenContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/api-tokens/:id/revoke',
  schema: {
    hide: true,
    params: positiveIntegerIdParamsSchema,
    response: { 200: tokenRecordSchema, 404: apiErrorSchema },
  },
}) satisfies RouteContract;

export const deleteApiTokenContract = defineRouteContract({
  method: 'DELETE',
  path: '/api/admin/api-tokens/:id',
  schema: { hide: true, params: positiveIntegerIdParamsSchema, response: { 404: apiErrorSchema } },
}) satisfies RouteContract;

export const apiTokenContracts = [
  createApiTokenContract,
  listApiTokensContract,
  getApiTokenAuditContract,
  revokeApiTokenContract,
  deleteApiTokenContract,
] as const;
