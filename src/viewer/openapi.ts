import fastifySwagger = require('@fastify/swagger');
import fastifySwaggerUi from '@fastify/swagger-ui';
import type { FastifySchema, FastifyInstance } from 'fastify';
import { apiErrorSchema, type AiRouteContract } from './contracts/common.js';
import { aiV1Contracts } from './contracts/v1/routes.js';
import { isRecord } from '../utils/helpers.js';

export const AI_BEARER_SECURITY_SCHEME = 'aiBearer' satisfies string;

type ResponseSchemas = Record<string, unknown>;

const contractsByOperationId: ReadonlyMap<string, AiRouteContract> = new Map(
  aiV1Contracts.map((contract) => [contract.operationId, contract]),
);

const ERROR_RESPONSE_METADATA: Readonly<Record<string, { description: string; example: unknown }>> = {
  '400': {
    description: 'The request schema or filter combination is invalid.',
    example: { code: 'INVALID_REQUEST', error: 'Request validation failed' },
  },
  '401': {
    description: 'The Bearer API token is missing, malformed, expired, revoked, or unknown.',
    example: { code: 'INVALID_API_TOKEN', error: 'The API token is invalid' },
  },
  '403': {
    description: 'The Bearer API token does not have the api:read scope.',
    example: { code: 'API_TOKEN_SCOPE_REQUIRED', error: 'The API token requires the api:read scope' },
  },
  '500': {
    description: 'An unexpected server failure occurred; internal details are never returned.',
    example: { code: 'INTERNAL_ERROR', error: 'Internal server error' },
  },
};

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch', 'options', 'head', 'trace'] as const;

function enrichAiOpenApiDocument(document: unknown): void {
  if (!isRecord(document) || !isRecord(document.paths)) return;
  for (const [path, pathValue] of Object.entries(document.paths)) {
    if (!path.startsWith('/api/v1/') || !isRecord(pathValue)) continue;
    for (const method of HTTP_METHODS) {
      const operation: unknown = pathValue[method];
      if (!isRecord(operation)) continue;
      const operationId: string = typeof operation.operationId === 'string' ? operation.operationId : '';
      const contract: AiRouteContract | undefined = contractsByOperationId.get(operationId);

      if (Array.isArray(operation.parameters)) {
        for (const parameter of operation.parameters) {
          if (!isRecord(parameter) || typeof parameter.name !== 'string') continue;
          const example: string | number | boolean | undefined =
            contract?.examples.parameters?.[parameter.name];
          if (example !== undefined) parameter.example = example;
        }
      }

      if (!isRecord(operation.responses)) continue;
      for (const [status, response] of Object.entries(operation.responses)) {
        if (!isRecord(response)) continue;
        const scope: 'api:read' | 'api:write' =
          method === 'get' || method === 'head' || operation['x-mcp-read-only'] === true
            ? 'api:read'
            : 'api:write';
        const responseMetadata: { readonly description: string; readonly example: unknown } =
          contract?.examples.errors?.[status] ??
          (status === '403'
            ? {
                description: `The API token does not have the ${scope} scope.`,
                example: {
                  code: 'API_TOKEN_SCOPE_REQUIRED',
                  error: `The API token requires the ${scope} scope`,
                },
              }
            : ERROR_RESPONSE_METADATA[status]);
        response.description =
          responseMetadata?.description ??
          (status === '200'
            ? `Successful ${typeof operation.summary === 'string' ? operation.summary.toLowerCase() : 'operation'} response.`
            : 'Documented API response.');

        if (!isRecord(response.content)) continue;
        const jsonMedia: unknown = response.content['application/json'];
        if (!isRecord(jsonMedia)) continue;
        if (
          /^2\d\d$/.test(status) &&
          isRecord(jsonMedia.schema) &&
          jsonMedia.schema.type === 'string' &&
          jsonMedia.schema.format === 'binary'
        ) {
          response.content = { 'application/octet-stream': jsonMedia };
          continue;
        }
        if (/^2\d\d$/.test(status) && contract?.examples.success !== undefined) {
          jsonMedia.example = contract.examples.success;
        } else if (responseMetadata) {
          jsonMedia.example = responseMetadata.example;
        }
      }
    }
  }
}

function secureAiRoute(schema: FastifySchema, url: string): FastifySchema {
  if (!url.startsWith('/api/v1/') || schema.hide === true) return schema;
  const existingResponses = schema.response as ResponseSchemas | undefined;
  const responses: ResponseSchemas = {
    ...(existingResponses ?? {}),
    400: existingResponses?.['400'] ?? apiErrorSchema,
    401: apiErrorSchema,
    403: apiErrorSchema,
    500: apiErrorSchema,
  };
  return {
    ...schema,
    security: [{ [AI_BEARER_SECURITY_SCHEME]: [] }],
    response: responses,
  };
}

/** One OpenAPI contract shared by production and route-level contract tests. */
export function createOpenApiOptions(): fastifySwagger.FastifyDynamicSwaggerOptions {
  return {
    hideUntagged: true,
    openapi: {
      info: {
        title: 'Weibo Group AI API',
        description:
          'Versioned API for querying archived Weibo group messages, users, groups and analytics, ' +
          'plus background archive exports, existing keyword/sender monitors, owned collection tasks and notification diagnostics, and sending text and image messages to owned groups. Operations have stable operationId values. ' +
          'Send API tokens as Bearer credentials; ' +
          'message-send operations require the api:write token scope.',
        version: '1.9.0',
      },
      servers: [{ url: '/', description: 'Current server' }],
      tags: [
        { name: 'assets', description: 'Owner-bound archived image reads' },
        { name: 'accounts', description: 'Monitored Weibo accounts and account-scoped groups' },
        { name: 'messages', description: 'Archived group messages, search, context and timelines' },
        { name: 'users', description: 'Group members and scraped user profiles' },
        { name: 'crawler', description: 'Collection completeness and crawl health' },
        { name: 'keywords', description: 'Literal keyword hit statistics' },
        { name: 'analytics', description: 'Bounded analytical queries with truncation metadata' },
        { name: 'collection', description: 'Owned crawl tasks and collection health' },
        { name: 'notifications', description: 'Owned notification diagnostics' },
        {
          name: 'exports',
          description: 'Owner-scoped background archive exports and authenticated downloads',
        },
        {
          name: 'monitor',
          description: 'Existing keyword/sender monitors, notification targets, hits and delivery outcomes',
        },
      ],
      components: {
        securitySchemes: {
          [AI_BEARER_SECURITY_SCHEME]: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'wg_ai_…',
            description: 'API token created by POST /api/admin/api-tokens. The raw value is shown once.',
          },
        },
      },
    },
    transform: ({ schema, url }) => ({ schema: secureAiRoute(schema, url), url }),
    transformObject: (documentObject) => {
      if ('openapiObject' in documentObject) {
        enrichAiOpenApiDocument(documentObject.openapiObject);
        return documentObject.openapiObject;
      }
      return documentObject.swaggerObject;
    },
  };
}

export async function registerViewerDocumentation(app: FastifyInstance): Promise<void> {
  await app.register(fastifySwagger, createOpenApiOptions());
  await app.register(fastifySwaggerUi, {
    routePrefix: '/api/docs',
    uiConfig: { docExpansion: 'list', deepLinking: true },
  });
}
