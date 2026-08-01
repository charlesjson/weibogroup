import {
  MARKET_DATA_ASSET_TYPES,
  type MarketDataAssetType,
  type MarketQuoteRequest,
} from './types.js';

export const MARKET_QUOTE_SYMBOL_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:/-]*$';
const MARKET_QUOTE_SYMBOL_REGEX = new RegExp(MARKET_QUOTE_SYMBOL_PATTERN, 'u');

export const marketQuoteRequestPropertiesSchema: Record<string, unknown> = {
  assetType: { type: 'string', enum: [...MARKET_DATA_ASSET_TYPES] },
  symbol: {
    type: 'string', minLength: 1, maxLength: 64, pattern: MARKET_QUOTE_SYMBOL_PATTERN,
  },
};

/** OpenAPI/LLM schema for the shared market quote request seam. */
export const marketQuoteRequestSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['assetType', 'symbol'],
  properties: marketQuoteRequestPropertiesSchema,
};

export class MarketQuoteRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MarketQuoteRequestError';
  }
}

/**
 * Parse the request shared by REST and LLM callers. Provider-specific rules
 * (for example XAU/USD and futures expiry syntax) stay in MarketDataService.
 */
export function parseMarketQuoteRequest(value: unknown): MarketQuoteRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new MarketQuoteRequestError('market quote arguments must be an object');
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key: string): boolean => key !== 'assetType' && key !== 'symbol')) {
    throw new MarketQuoteRequestError('market quote arguments contain unknown fields');
  }
  const assetType: unknown = record.assetType;
  const symbol: unknown = record.symbol;
  if (!MARKET_DATA_ASSET_TYPES.includes(assetType as MarketDataAssetType)
    || typeof symbol !== 'string'
    || !symbol.trim()
    || symbol.trim().length > 64
    || !MARKET_QUOTE_SYMBOL_REGEX.test(symbol.trim())) {
    throw new MarketQuoteRequestError('assetType and symbol are required; assetType must be stock, gold, future, or crypto');
  }
  return { assetType: assetType as MarketDataAssetType, symbol: symbol.trim() };
}
