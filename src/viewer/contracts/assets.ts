import { defineRouteContract, type RouteContract } from './common.js';

export interface AssetProxyQuery {
  accountId: string;
  url: string;
  filename?: string;
  transcode?: 'mp3';
  /** Marks an image as a profile avatar for permanent server-side caching. */
  avatar?: 1;
  /** A unique retry token bypasses browser and server image caches. */
  refresh?: number;
}

export const proxyAssetContract = defineRouteContract({
  method: 'GET',
  path: '/api/ui/assets/proxy',
  schema: {
    querystring: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'url'],
      properties: {
        accountId: { type: 'string', minLength: 1 },
        url: { type: 'string', minLength: 1 },
        filename: { type: 'string', minLength: 1 },
        transcode: { type: 'string', enum: ['mp3'] },
        avatar: { type: 'integer', enum: [1] },
        refresh: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      },
    },
  },
}) satisfies RouteContract;

export interface VideoResolveQuery {
  accountId: string;
  url: string;
}
export const resolveVideoContract = defineRouteContract({
  method: 'GET',
  path: '/api/ui/assets/video',
  schema: {
    querystring: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'url'],
      properties: {
        accountId: { type: 'string', minLength: 1 },
        url: { type: 'string', minLength: 1, maxLength: 4096 },
      },
    },
  },
}) satisfies RouteContract;

export const assetContracts = [proxyAssetContract, resolveVideoContract] as const;
