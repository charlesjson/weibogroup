import { defineRouteContract } from './common.js';

export interface AssetProxyQuery {
  accountId: string;
  url: string;
  filename?: string;
  transcode?: 'mp3';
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
      },
    },
  },
});

export const assetContracts = [proxyAssetContract] as const;
