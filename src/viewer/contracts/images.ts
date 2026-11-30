import { imageQuerySchema } from '../../http/image-payload.js';
import { apiErrorSchema, defineAiRouteContract, type RouteContract } from './common.js';
export type { MessageImageKey } from '../../http/image-payload.js';
export const getMessageImageContract = defineAiRouteContract('getMessageImage', {
  method: 'GET',
  path: '/messages/image',
  schema: {
    tags: ['assets'],
    summary: 'Read an owned archived message image',
    'x-mcp-enabled': false,
    description:
      'Requires api:read. Returns PNG/JPEG/WebP/GIF bytes for an exact owned, non-deleted archive asset. The server resolves stored image URLs and Weibo cookies, reusing the UI asset proxy/cache; caller-supplied URLs are not accepted. Source is bounded to 20 MiB. Binary response headers bind the selector and digest. A native Harness adapter converts it into durable image content for a vision-capable model; a URL or attachment filename alone does not establish visual access. GIF model admission may retain a static raster frame.',
    querystring: imageQuerySchema,
    response: {
      200: { type: 'string', format: 'binary' },
      400: apiErrorSchema,
      404: apiErrorSchema,
      413: apiErrorSchema,
      415: apiErrorSchema,
      502: apiErrorSchema,
      504: apiErrorSchema,
    },
  },
  examples: {
    parameters: {
      accountId: 'account-id',
      groupId: 'group-id',
      messageId: 'message-id',
      assetType: 'image',
      assetKey: 'image-key',
      imageIndex: 0,
    },
    errors: {
      404: {
        description: 'Unknown/foreign/deleted message or asset, or a missing source image.',
        example: { code: 'IMAGE_NOT_FOUND', error: 'Archived image not found' },
      },
      413: {
        description: 'The source image exceeds the server byte limit.',
        example: { code: 'ASSET_TOO_LARGE', error: 'Image exceeds the size limit' },
      },
      415: {
        description: 'The selected asset or returned bytes are not a supported raster.',
        example: {
          code: 'IMAGE_UNSUPPORTED_FORMAT',
          error: 'Only PNG, JPEG, WebP and GIF images are supported',
        },
      },
      502: {
        description: 'The archived image source could not return a complete valid image.',
        example: { code: 'IMAGE_SOURCE_UNAVAILABLE', error: 'Image source is unavailable' },
      },
      504: {
        description: 'The source request timed out.',
        example: { code: 'ASSET_FETCH_TIMEOUT', error: 'Image source request timed out' },
      },
    },
  },
}) satisfies RouteContract;
export const imageAiContracts = [getMessageImageContract] as const;
