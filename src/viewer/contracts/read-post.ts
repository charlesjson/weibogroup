import { apiErrorSchema, defineAiRouteContract, type RouteContract } from './common.js';

const identifier = { type: 'string', minLength: 1, maxLength: 512 } as const;
const nullableString = { anyOf: [{ type: 'string' }, { type: 'null' }] } as const;
const postFields = {
  id: identifier,
  url: { type: 'string' },
  author: nullableString,
  publishedAt: nullableString,
  text: { type: 'string' },
  complete: { type: 'boolean' },
} as const;
const postSchema = {
  type: 'object',
  required: Object.keys(postFields),
  properties: { ...postFields, quotedPost: { type: 'object', additionalProperties: true } },
  additionalProperties: false,
} as const;
export const readPostContract = defineAiRouteContract('readPost', {
  method: 'POST',
  path: '/posts/read',
  schema: {
    tags: ['messages'],
    summary: 'Read one Weibo post with an owned account',
    description:
      'Reads an archived share or an individual Weibo status URL, including t.cn redirects. Use accountId and either url or the groupId/messageId/assetKey tuple. Set refresh to read the live post. complete=false indicates partial evidence; quotedPost is the original status of a repost.',
    'x-mcp-read-only': true,
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: identifier,
        url: { type: 'string', minLength: 1, maxLength: 4096 },
        groupId: identifier,
        messageId: identifier,
        assetKey: { type: 'string', minLength: 1, maxLength: 4096 },
        assetType: identifier,
        refresh: { type: 'boolean', default: false },
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['source', 'readAt', 'complete', 'post'],
        properties: {
          source: { type: 'string', enum: ['archive', 'api', 'page'] },
          readAt: { type: 'string' },
          archivedAt: { type: 'string' },
          complete: { type: 'boolean' },
          post: { anyOf: [postSchema, { type: 'null' }] },
          reason: { type: 'string' },
          summary: { type: 'string' },
          url: { type: 'string' },
        },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
      502: apiErrorSchema,
      503: apiErrorSchema,
      504: apiErrorSchema,
    },
  },
  examples: {
    errors: {
      404: {
        description: 'Account or archive attachment unavailable',
        example: { code: 'POST_NOT_FOUND', error: 'Owned post attachment unavailable' },
      },
      502: {
        description: 'Live post unavailable',
        example: { code: 'POST_UNAVAILABLE', error: 'The requested live post could not be read' },
      },
      503: {
        description: 'Collector unavailable',
        example: { code: 'COLLECTOR_UNAVAILABLE', error: 'Account collector unavailable' },
      },
      504: {
        description: 'Live read timed out',
        example: { code: 'POST_READ_TIMEOUT', error: 'The requested live post could not be read' },
      },
    },
    success: {
      source: 'api',
      readAt: '2026-11-18T12:00:00Z',
      complete: true,
      post: {
        id: '123',
        url: 'https://weibo.com/detail/123',
        author: 'Example',
        publishedAt: null,
        text: 'Example post',
        complete: true,
      },
    },
  },
}) satisfies RouteContract;
