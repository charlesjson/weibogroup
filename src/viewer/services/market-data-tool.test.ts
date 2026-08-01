import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { MarketQuote } from '../../market-data/types.js';
import type { MarketQuoteProvider } from '../../market-data/service.js';
import { createMarketQuoteTool } from './market-data-tool.js';

const quote: MarketQuote = {
  source: 'twelvedata', assetType: 'stock', symbol: 'AAPL', instrumentType: 'stock',
  name: 'Apple Inc.', venue: 'NASDAQ', currency: 'USD', price: 200.5, change: 1,
  changePercent: 0.5, bid: null, ask: null, volume: 100,
  asOf: '2026-08-01T12:00:00.000Z', receivedAt: '2026-08-01T12:00:05.000Z',
  freshness: 'latest-available', isDelayed: true, marketStatus: 'open',
  note: 'Provider data may be delayed; not investment advice.',
};

describe('market_quote AI tool', () => {
  test('advertises a strict quote schema and returns normalized provider data', async () => {
    const provider: MarketQuoteProvider = { quote: async () => quote };
    const tool = createMarketQuoteTool(provider);

    assert.equal(tool.definition.function.name, 'market_quote');
    assert.match(tool.definition.function.description, /来源|时间|投资建议/u);
    assert.deepEqual(tool.definition.function.parameters, {
      type: 'object',
      additionalProperties: false,
      required: ['assetType', 'symbol'],
      properties: {
        assetType: { type: 'string', enum: ['stock', 'gold', 'future', 'crypto'] },
        symbol: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9][A-Za-z0-9._:/-]*$' },
      },
    });
    assert.deepEqual(JSON.parse(await tool.execute('{"assetType":"stock","symbol":"AAPL"}')), quote);
  });

  test('returns a stable structured error for malformed tool input', async () => {
    const provider: MarketQuoteProvider = { quote: async () => quote };
    const tool = createMarketQuoteTool(provider);
    const result = JSON.parse(await tool.execute('{"assetType":"bond","symbol":"ABC"}')) as {
      error?: { code?: string };
    };
    assert.equal(result.error?.code, 'MARKET_DATA_INVALID_INPUT');
    const unknownField = JSON.parse(await tool.execute('{"assetType":"stock","symbol":"AAPL","extra":true}')) as {
      error?: { code?: string };
    };
    assert.equal(unknownField.error?.code, 'MARKET_DATA_INVALID_INPUT');
  });
});
