import type fastifySwagger = require('@fastify/swagger');
import type { FastifySchema } from 'fastify';
import { apiErrorSchema } from './routes/v1-schemas.js';

export const AI_BEARER_SECURITY_SCHEME = 'aiBearer';

type ResponseSchemas = Record<string, unknown>;

function secureAiRoute(schema: FastifySchema, url: string): FastifySchema {
  if (!url.startsWith('/api/v1/') || schema.hide === true) return schema;
  const existingResponses = schema.response as ResponseSchemas | undefined;
  const responses: ResponseSchemas = {
    ...(existingResponses ?? {}),
    400: existingResponses?.['400'] ?? apiErrorSchema,
    401: apiErrorSchema,
    403: apiErrorSchema,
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
        description: 'Strict, versioned read API for querying archived Weibo group messages, users, groups and analytics. '
          + 'Use stable operationId values as AI tool names and send API tokens as Bearer credentials.',
        version: '1.0.0',
      },
      servers: [{ url: '/', description: 'Current server' }],
      tags: [
        { name: 'accounts', description: 'Monitored Weibo accounts and account-scoped groups' },
        { name: 'messages', description: 'Archived group messages, search, context and timelines' },
        { name: 'users', description: 'Group members and scraped user profiles' },
        { name: 'crawler', description: 'Collection completeness and crawl health' },
        { name: 'keywords', description: 'Literal keyword hit statistics' },
        { name: 'analytics', description: 'Bounded analytical queries with truncation metadata' },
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
  };
}
