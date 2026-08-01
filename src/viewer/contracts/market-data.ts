import {
  MARKET_DATA_ASSET_TYPES,
  MARKET_DATA_PROVIDERS,
  type MarketDataAssetType,
  type MarketDataProvider,
  type MarketDataSettingsPatch,
} from '../../market-data/types.js';
import {
  MARKET_QUOTE_SYMBOL_PATTERN,
  marketQuoteRequestPropertiesSchema,
  marketQuoteRequestSchema,
} from '../../market-data/request.js';
import { apiErrorSchema, defineAiRouteContract, defineRouteContract } from './common.js';

export type { MarketDataProviderPatch } from '../../market-data/types.js';
export type UpdateMarketDataSettingsBody = MarketDataSettingsPatch;

const assetTypeEnum: string[] = [...MARKET_DATA_ASSET_TYPES];
const providerEnum: string[] = [...MARKET_DATA_PROVIDERS];

export interface MarketQuoteQuery {
  assetType: MarketDataAssetType;
  symbol: string;
}

const marketDataProviderResponseSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['enabled', 'baseUrl', 'apiKeyConfigured', 'apiKeyHint'],
  properties: {
    enabled: { type: 'boolean' },
    baseUrl: { type: 'string' },
    apiKeyConfigured: { type: 'boolean' },
    apiKeyHint: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
};

const marketDataSettingsResponseSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['enabled', 'requestTimeoutMs', 'maxResponseBytes', 'cacheTtlMs', 'routes', 'providers', 'updatedAt'],
  properties: {
    enabled: { type: 'boolean' },
    requestTimeoutMs: { type: 'integer' },
    maxResponseBytes: { type: 'integer' },
    cacheTtlMs: { type: 'integer' },
    routes: {
      type: 'object', additionalProperties: false, required: assetTypeEnum,
      properties: Object.fromEntries(MARKET_DATA_ASSET_TYPES.map((assetType: MarketDataAssetType) => [assetType, { type: 'string', enum: providerEnum }])),
    },
    providers: {
      type: 'object', additionalProperties: false, required: providerEnum,
      properties: Object.fromEntries(MARKET_DATA_PROVIDERS.map((provider: MarketDataProvider) => [provider, marketDataProviderResponseSchema])),
    },
    updatedAt: { type: 'integer' },
  },
};

const providerPatchSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    enabled: { type: 'boolean' },
    baseUrl: { type: 'string', minLength: 1, maxLength: 2000 },
    apiKey: { anyOf: [{ type: 'string', minLength: 1, maxLength: 1000 }, { type: 'null' }] },
  },
};

export const getMarketDataSettingsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/market-data-settings',
  schema: { hide: true, response: { 200: marketDataSettingsResponseSchema, 403: apiErrorSchema } },
});

export const updateMarketDataSettingsContract = defineRouteContract({
  method: 'PATCH',
  path: '/api/admin/market-data-settings',
  schema: {
    hide: true,
    body: {
      type: 'object', additionalProperties: false, minProperties: 1,
      properties: {
        enabled: { type: 'boolean' },
        requestTimeoutMs: { type: 'integer', minimum: 500, maximum: 30_000 },
        maxResponseBytes: { type: 'integer', minimum: 16 * 1024, maximum: 4 * 1024 * 1024 },
        cacheTtlMs: { type: 'integer', minimum: 0, maximum: 60_000 },
        routes: {
          type: 'object', additionalProperties: false,
          properties: Object.fromEntries(MARKET_DATA_ASSET_TYPES.map((assetType: MarketDataAssetType) => [assetType, { type: 'string', enum: providerEnum }])),
        },
        providers: {
          type: 'object', additionalProperties: false,
          properties: Object.fromEntries(MARKET_DATA_PROVIDERS.map((provider: MarketDataProvider) => [provider, providerPatchSchema])),
        },
      },
    },
    response: { 200: marketDataSettingsResponseSchema, 400: apiErrorSchema, 403: apiErrorSchema },
  },
});

const marketQuoteResponseSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'source', 'assetType', 'symbol', 'instrumentType', 'name', 'venue', 'currency', 'price',
    'change', 'changePercent', 'bid', 'ask', 'volume', 'asOf', 'receivedAt', 'freshness',
    'isDelayed', 'marketStatus', 'note',
  ],
  properties: {
    source: { type: 'string', enum: providerEnum },
    assetType: { type: 'string', enum: assetTypeEnum },
    symbol: { type: 'string' },
    instrumentType: { type: 'string', enum: ['stock', 'spot', 'future', 'crypto'] },
    name: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    venue: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    currency: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    price: { type: 'number' },
    change: { anyOf: [{ type: 'number' }, { type: 'null' }] },
    changePercent: { anyOf: [{ type: 'number' }, { type: 'null' }] },
    bid: { anyOf: [{ type: 'number' }, { type: 'null' }] },
    ask: { anyOf: [{ type: 'number' }, { type: 'null' }] },
    volume: { anyOf: [{ type: 'number' }, { type: 'null' }] },
    asOf: { type: 'string' },
    receivedAt: { type: 'string' },
    freshness: { type: 'string', enum: ['realtime', 'delayed', 'latest-available', 'unknown'] },
    isDelayed: { type: 'boolean' },
    marketStatus: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    note: { type: 'string' },
  },
};

export const marketQuoteContract = defineAiRouteContract('marketQuote', {
  method: 'GET',
  path: '/market/quote',
  schema: {
    tags: ['market'],
    summary: 'Get a read-only market quote',
    description: 'Returns one bounded quote for a stock, spot gold, futures contract, or cryptocurrency. The response always includes source, timestamps, and freshness; it is not an investment recommendation or an execution price.',
    querystring: {
      ...marketQuoteRequestSchema,
      properties: {
        ...marketQuoteRequestPropertiesSchema,
        assetType: { type: 'string', enum: assetTypeEnum, description: 'Asset class: stock, gold (spot XAU/USD when routed to Twelve Data), future, or crypto.' },
        symbol: { type: 'string', minLength: 1, maxLength: 64, pattern: MARKET_QUOTE_SYMBOL_PATTERN, description: 'Provider symbol. Examples: AAPL, XAU/USD, GCZ6, BTCUSDT.' },
      },
    },
    response: {
      200: marketQuoteResponseSchema,
      400: apiErrorSchema,
      429: apiErrorSchema,
      502: apiErrorSchema,
      503: apiErrorSchema,
      504: apiErrorSchema,
    },
  },
  examples: {
    parameters: { assetType: 'stock', symbol: 'AAPL' },
    success: {
      source: 'twelvedata', assetType: 'stock', symbol: 'AAPL', instrumentType: 'stock',
      name: 'Apple Inc.', venue: 'NASDAQ', currency: 'USD', price: 200.5, change: 1,
      changePercent: 0.5, bid: null, ask: null, volume: 100, asOf: '2026-08-01T12:00:00.000Z',
      receivedAt: '2026-08-01T12:00:05.000Z', freshness: 'latest-available', isDelayed: true,
      marketStatus: 'open', note: 'Provider data may be delayed; not investment advice.',
    },
    errors: {
      '429': { description: 'The selected market data provider rate limit was reached.', example: { code: 'MARKET_DATA_RATE_LIMITED', error: 'Market data provider rate limit reached' } },
      '502': { description: 'The selected market data provider returned an invalid or failed response.', example: { code: 'MARKET_DATA_PROVIDER_ERROR', error: 'Market data provider request failed' } },
      '503': { description: 'Market data is disabled or not configured for the selected asset route.', example: { code: 'MARKET_DATA_NOT_CONFIGURED', error: 'Market data provider is not configured' } },
      '504': { description: 'The selected market data provider did not respond before the bounded timeout.', example: { code: 'MARKET_DATA_TIMEOUT', error: 'Market data provider request timed out' } },
    },
  },
});

export const marketDataContracts = [getMarketDataSettingsContract, updateMarketDataSettingsContract] as const;
