import { defineRouteContract, type RouteContract } from './common.js';

export interface WeiboEmojiParams {
  filename: string;
}

export const getWeiboEmojiManifestContract = defineRouteContract({
  method: 'GET',
  path: '/api/ui/emojis/manifest',
  schema: {
    hide: true,
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['emojis', 'updatedAt', 'count'],
        properties: {
          emojis: { type: 'object', additionalProperties: { type: 'string' } },
          updatedAt: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
          count: { type: 'integer' },
        },
      },
    },
  },
}) satisfies RouteContract;

export const getWeiboEmojiContract = defineRouteContract({
  method: 'GET',
  path: '/api/ui/emojis/:filename',
  schema: {
    hide: true,
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['filename'],
      properties: {
        // Keep this in sync with normalizeWeiboEmojiFilename(). Fastify
        // validates before the handler so malformed path values never reach
        // URL construction or the database.
        filename: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,158}\\.(?:png|gif)$' },
      },
    },
    response: {
      400: { type: 'object', properties: { code: { type: 'string' }, error: { type: 'string' } } },
      404: { type: 'object', properties: { code: { type: 'string' }, error: { type: 'string' } } },
    },
  },
}) satisfies RouteContract;

export const emojiContracts = [getWeiboEmojiManifestContract, getWeiboEmojiContract] as const;
