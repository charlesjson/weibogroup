import type { FastifyInstance } from 'fastify';
import {
  API_TOKEN_SCOPES,
  apiTokenPrefix,
  generateApiToken,
  hashApiToken,
  type ApiTokenScope,
} from '../../api-token.js';
import type { ViewerContext } from '../context.js';
import { requirePrincipal } from '../user-auth.js';
import { apiErrorSchema } from './v1-schemas.js';

interface CreateApiTokenBody {
  name: string;
  scopes: ApiTokenScope[];
  expiresAt?: number;
}

interface ApiTokenIdParams {
  id: string;
}

interface ApiTokenAuditQuery {
  limit?: number;
  offset?: number;
  from?: number;
  to?: number;
  outcome?: 'all' | 'success' | 'error';
}

const tokenRecordSchema = {
  type: 'object', additionalProperties: false,
  required: [
    'id', 'name', 'prefix', 'scopes', 'status', 'expiresAt', 'lastUsedAt', 'revokedAt',
    'requestCount', 'errorCount', 'errorRate', 'averageDurationMs', 'lastStatusCode', 'createdAt',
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

const auditRecordSchema = {
  type: 'object', additionalProperties: false,
  required: ['id', 'tokenId', 'requestId', 'method', 'route', 'statusCode', 'durationMs', 'createdAt'],
  properties: {
    id: { type: 'integer' }, tokenId: { type: 'integer' }, requestId: { type: 'string' },
    method: { type: 'string' }, route: { type: 'string' },
    operationId: { type: 'string' }, accountId: { type: 'string' }, groupId: { type: 'string' },
    statusCode: { type: 'integer' }, durationMs: { type: 'integer' }, errorCode: { type: 'string' },
    createdAt: { type: 'integer' },
  },
} as const;

const idParamsSchema = {
  type: 'object', additionalProperties: false, required: ['id'],
  properties: { id: { type: 'string', pattern: '^[1-9]\\d*$' } },
} as const;

function parseTokenId(value: string): number | undefined {
  if (!/^[1-9]\d*$/.test(value)) return undefined;
  const id = Number.parseInt(value, 10);
  return Number.isSafeInteger(id) ? id : undefined;
}

export function registerApiTokenRoutes(app: FastifyInstance, context: ViewerContext): void {
  app.post<{ Body: CreateApiTokenBody }>('/api/admin/api-tokens', {
    schema: {
      hide: true,
      body: {
        type: 'object', additionalProperties: false, required: ['name', 'scopes'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 100 },
          scopes: {
            type: 'array', minItems: 1, uniqueItems: true,
            items: { type: 'string', enum: API_TOKEN_SCOPES },
          },
          expiresAt: {
            type: 'integer', minimum: 1, maximum: 2_147_483_647,
            description: 'Optional expiration as Unix epoch seconds (not milliseconds)',
          },
        },
      },
      response: {
        201: {
          type: 'object', additionalProperties: false, required: ['token', 'record'],
          properties: { token: { type: 'string' }, record: tokenRecordSchema },
        },
        400: apiErrorSchema,
      },
    },
  }, async (request, reply) => {
    const name = request.body.name.trim();
    if (!name) {
      return reply.code(400).send({ code: 'INVALID_TOKEN_NAME', error: 'name must not be blank' });
    }
    const now = Math.floor(Date.now() / 1000);
    if (request.body.expiresAt !== undefined && request.body.expiresAt <= now) {
      return reply.code(400).send({ code: 'INVALID_TOKEN_EXPIRY', error: 'expiresAt must be in the future' });
    }

    const token = generateApiToken();
    const principal = requirePrincipal(request);
    const record = await context.db.apiTokens.create({
      ownerUserId: principal.userId,
      name,
      tokenHash: hashApiToken(token),
      prefix: apiTokenPrefix(token),
      scopes: request.body.scopes,
      expiresAt: request.body.expiresAt,
    });
    return reply.code(201).send({ token, record });
  });

  app.get('/api/admin/api-tokens', {
    schema: {
      hide: true,
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['tokens'],
          properties: { tokens: { type: 'array', items: tokenRecordSchema } },
        },
      },
    },
  }, async (request) => ({ tokens: await context.db.apiTokens.list(requirePrincipal(request).userId) }));

  app.get<{ Params: ApiTokenIdParams; Querystring: ApiTokenAuditQuery }>('/api/admin/api-tokens/:id/audit', {
    schema: {
      hide: true,
      params: idParamsSchema,
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
          offset: { type: 'integer', minimum: 0, maximum: 2_147_483_647, default: 0 },
          from: { type: 'integer', minimum: 0, maximum: 2_147_483_647 },
          to: { type: 'integer', minimum: 0, maximum: 2_147_483_647 },
          outcome: { type: 'string', enum: ['all', 'success', 'error'], default: 'all' },
        },
      },
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['token', 'logs', 'total'],
          properties: {
            token: tokenRecordSchema,
            logs: { type: 'array', items: auditRecordSchema },
            total: { type: 'integer' },
          },
        },
        400: apiErrorSchema,
        404: apiErrorSchema,
      },
    },
  }, async (request, reply) => {
    const id = parseTokenId(request.params.id);
    if (id === undefined) return reply.code(404).send({ code: 'API_TOKEN_NOT_FOUND', error: 'API token not found' });
    if (request.query.from !== undefined && request.query.to !== undefined && request.query.from > request.query.to) {
      return reply.code(400).send({ code: 'INVALID_AUDIT_RANGE', error: 'from must be earlier than or equal to to' });
    }
    const ownerUserId = requirePrincipal(request).userId;
    const token = await context.db.apiTokens.get(ownerUserId, id);
    if (!token) return reply.code(404).send({ code: 'API_TOKEN_NOT_FOUND', error: 'API token not found' });
    const result = await context.db.apiTokens.listAuditLogs(ownerUserId, id, request.query);
    return { token, ...result };
  });

  app.post<{ Params: ApiTokenIdParams }>('/api/admin/api-tokens/:id/revoke', {
    schema: { hide: true, params: idParamsSchema, response: { 200: tokenRecordSchema, 404: apiErrorSchema } },
  }, async (request, reply) => {
    const id = parseTokenId(request.params.id);
    const token = id === undefined ? undefined : await context.db.apiTokens.revoke(requirePrincipal(request).userId, id);
    if (!token) return reply.code(404).send({ code: 'API_TOKEN_NOT_FOUND', error: 'API token not found' });
    return token;
  });

  app.delete<{ Params: ApiTokenIdParams }>('/api/admin/api-tokens/:id', {
    schema: { hide: true, params: idParamsSchema, response: { 404: apiErrorSchema } },
  }, async (request, reply) => {
    const id = parseTokenId(request.params.id);
    const destroyed = id !== undefined && await context.db.apiTokens.destroy(requirePrincipal(request).userId, id);
    if (!destroyed) return reply.code(404).send({ code: 'API_TOKEN_NOT_FOUND', error: 'API token not found' });
    return reply.code(204).send();
  });
}
