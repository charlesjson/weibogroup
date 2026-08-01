import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseMarketQuoteRequest } from './request.js';

describe('market quote request parser', () => {
  test('trims and normalizes the shared request shape', () => {
    assert.deepEqual(parseMarketQuoteRequest({ assetType: 'stock', symbol: '  aapl  ' }), {
      assetType: 'stock',
      symbol: 'aapl',
    });
  });

  test('rejects unknown fields and invalid values at the shared seam', () => {
    assert.throws(
      () => parseMarketQuoteRequest({ assetType: 'stock', symbol: 'AAPL', extra: true }),
      /unknown fields/u,
    );
    assert.throws(
      () => parseMarketQuoteRequest({ assetType: 'bond', symbol: 'ABC' }),
      /assetType and symbol are required/u,
    );
    assert.throws(
      () => parseMarketQuoteRequest({ assetType: 'stock', symbol: 'AAPL?' }),
      /assetType and symbol are required/u,
    );
  });
});
