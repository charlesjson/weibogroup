import {
  MARKET_DATA_ASSET_TYPES,
  type MarketDataAssetType,
  type MarketQuoteRequest,
} from '../../market-data/types.js';
import { MarketDataError, type MarketQuoteProvider } from '../../market-data/service.js';
import type { ConversationAiTool } from '../../llm/conversation.js';
import type { LlmToolDefinition } from '../../llm/chat-client.js';

const definition: LlmToolDefinition = {
  type: 'function',
  function: {
    name: 'market_quote',
    description: '查询单个股票、黄金、期货合约或加密货币的最新行情。必须返回来源、时间和 freshness；黄金要区分 XAU/USD 现货与黄金期货。数据可能延迟，不构成投资建议。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['assetType', 'symbol'],
      properties: {
        assetType: { type: 'string', enum: [...MARKET_DATA_ASSET_TYPES] },
        symbol: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9][A-Za-z0-9._:/-]*$' },
      },
    },
  },
};

function parseInput(argumentsJson: string): MarketQuoteRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson) as unknown;
  } catch {
    throw new MarketDataError('MARKET_DATA_INVALID_INPUT', 'market_quote arguments must be valid JSON', 400);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new MarketDataError('MARKET_DATA_INVALID_INPUT', 'market_quote arguments must be an object', 400);
  }
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).some((key: string): boolean => key !== 'assetType' && key !== 'symbol')) {
    throw new MarketDataError('MARKET_DATA_INVALID_INPUT', 'market_quote arguments contain unknown fields', 400);
  }
  const assetType: unknown = record.assetType;
  const symbol: unknown = record.symbol;
  if (!MARKET_DATA_ASSET_TYPES.includes(assetType as MarketDataAssetType)
    || typeof symbol !== 'string'
    || !symbol.trim()
    || symbol.trim().length > 64
    || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u.test(symbol.trim())) {
    throw new MarketDataError('MARKET_DATA_INVALID_INPUT', 'assetType and symbol are required; assetType must be stock, gold, future, or crypto', 400);
  }
  return { assetType: assetType as MarketDataAssetType, symbol: symbol.trim() };
}

function errorResult(error: unknown): string {
  if (error instanceof MarketDataError) return JSON.stringify({ error: { code: error.code, error: error.message } });
  return JSON.stringify({ error: { code: 'MARKET_DATA_TOOL_FAILED', error: 'Market data could not be loaded' } });
}

export function createMarketQuoteTool(provider: MarketQuoteProvider): ConversationAiTool {
  return {
    definition,
    execute: async (argumentsJson: string): Promise<string> => {
      try {
        return JSON.stringify(await provider.quote(parseInput(argumentsJson)));
      } catch (error: unknown) {
        return errorResult(error);
      }
    },
  };
}
