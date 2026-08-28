import {
  marketQuoteRequestSchema,
  parseMarketQuoteRequest,
  MarketQuoteRequestError,
} from '../../market-data/request.js';
import { MarketDataError, type MarketQuoteProvider } from '../../market-data/service.js';
import type { MarketQuoteRequest } from '../../market-data/types.js';
import type { ConversationAiTool } from '../../llm/conversation.js';
import type { LlmToolDefinition } from '../../llm/chat-client.js';
import { rootLogger } from '../../logger.js';

const definition: LlmToolDefinition = {
  type: 'function',
  function: {
    name: 'market_quote',
    description: '查询单个股票、黄金、期货合约或加密货币的最新行情。必须返回来源、时间和 freshness；黄金要区分 XAU/USD 现货与黄金期货。数据可能延迟，不构成投资建议。',
    parameters: marketQuoteRequestSchema,
  },
};

function errorType(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function parseInput(argumentsJson: string): MarketQuoteRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson) as unknown;
  } catch {
    rootLogger.debug({ reason: 'invalid_json', argumentLength: argumentsJson.length }, 'market quote tool input rejected');
    throw new MarketDataError('MARKET_DATA_INVALID_INPUT', 'market_quote arguments must be valid JSON', 400);
  }
  try {
    return parseMarketQuoteRequest(parsed);
  } catch (error: unknown) {
    if (error instanceof MarketQuoteRequestError) {
      rootLogger.debug({ reason: 'invalid_request', errorType: errorType(error) }, 'market quote tool input rejected');
      throw new MarketDataError('MARKET_DATA_INVALID_INPUT', error.message, 400);
    }
    rootLogger.warn({ reason: 'request_parser_failed', errorType: errorType(error) }, 'market quote tool input parser failed');
    throw error;
  }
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
        rootLogger.warn({
          errorType: errorType(error),
          ...(error instanceof MarketDataError ? { code: error.code } : {}),
        }, 'market quote tool request failed');
        return errorResult(error);
      }
    },
  };
}
