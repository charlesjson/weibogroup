import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type {
  MarketDataConfig,
} from './types.js';
import { MarketDataError, MarketDataService } from './service.js';

const fixedNow: Date = new Date('2026-08-01T12:00:05.000Z');

function testConfig(overrides: Partial<MarketDataConfig> = {}): MarketDataConfig {
  return {
    enabled: true,
    requestTimeoutMs: 1000,
    maxResponseBytes: 128 * 1024,
    cacheTtlMs: 10_000,
    routes: {
      stock: 'twelvedata',
      gold: 'twelvedata',
      future: 'massive',
      crypto: 'binance',
    },
    providers: {
      twelvedata: { enabled: true, baseUrl: 'https://api.twelvedata.com', apiKey: 'td-test-key' },
      massive: { enabled: true, baseUrl: 'https://api.massive.com', apiKey: 'massive-test-key' },
      binance: { enabled: true, baseUrl: 'https://api.binance.com' },
    },
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('MarketDataService', () => {
  test('normalizes a Twelve Data stock quote and bounds repeated requests with the cache', async () => {
    const requests: Array<{ url: string; authorization: string | undefined }> = [];
    let fetchCount = 0;
    const service = new MarketDataService({
      getConfig: () => testConfig(),
      now: () => fixedNow,
      fetch: async (input, init): Promise<Response> => {
        fetchCount += 1;
        requests.push({
          url: String(input),
          authorization: new Headers(init?.headers).get('authorization') ?? undefined,
        });
        return jsonResponse({
          symbol: 'AAPL', name: 'Apple Inc.', exchange: 'NASDAQ', currency: 'USD',
          datetime: '2026-08-01T12:00:00Z', close: '200.50', previous_close: '199.50',
          change: '1.00', percent_change: '0.5013', volume: '100', is_market_open: true,
        });
      },
    });

    const first = await service.quote({ assetType: 'stock', symbol: 'aapl' });
    const second = await service.quote({ assetType: 'stock', symbol: 'AAPL' });

    assert.equal(fetchCount, 1);
    assert.equal(requests[0]?.authorization, 'apikey td-test-key');
    assert.match(requests[0]?.url ?? '', /\/quote\?symbol=AAPL$/u);
    assert.deepEqual(second, first);
    assert.deepEqual(first, {
      source: 'twelvedata',
      assetType: 'stock',
      symbol: 'AAPL',
      instrumentType: 'stock',
      name: 'Apple Inc.',
      venue: 'NASDAQ',
      currency: 'USD',
      price: 200.5,
      change: 1,
      changePercent: 0.5013,
      bid: null,
      ask: null,
      volume: 100,
      asOf: '2026-08-01T12:00:00.000Z',
      receivedAt: '2026-08-01T12:00:05.000Z',
      freshness: 'latest-available',
      isDelayed: true,
      marketStatus: 'open',
      note: '行情来自 Twelve Data，可能受账户套餐延迟影响；不构成投资建议。',
    });
  });

  test('coalesces concurrent requests and evicts old cache entries at the fixed bound', async () => {
    let fetchCount = 0;
    const service = new MarketDataService({
      getConfig: () => testConfig(),
      now: () => fixedNow,
      fetch: async (): Promise<Response> => {
        fetchCount += 1;
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
        return jsonResponse({ symbol: 'AAPL', close: '200.50', datetime: '2026-08-01T12:00:00Z' });
      },
    });

    await Promise.all([
      service.quote({ assetType: 'stock', symbol: 'AAPL' }),
      service.quote({ assetType: 'stock', symbol: 'AAPL' }),
    ]);
    assert.equal(fetchCount, 1);

    for (let index = 0; index < 512; index += 1) {
      await service.quote({ assetType: 'stock', symbol: `S${index}` });
    }
    await service.quote({ assetType: 'stock', symbol: 'AAPL' });
    assert.equal(fetchCount, 514);
  });

  test('keeps gold as XAU/USD spot and rejects futures without an expiry contract', async () => {
    const service = new MarketDataService({
      getConfig: () => testConfig(),
      now: () => fixedNow,
      fetch: async (): Promise<Response> => jsonResponse({
        symbol: 'XAU/USD', name: 'Gold Spot', exchange: 'OTC', currency: 'USD',
        datetime: '2026-08-01T12:00:00Z', close: '2400.50', change: '1', percent_change: '0.04',
      }),
    });
    const gold = await service.quote({ assetType: 'gold', symbol: 'gold' });
    assert.equal(gold.symbol, 'XAU/USD');
    assert.equal(gold.instrumentType, 'spot');
    assert.match(gold.note, /不是 LBMA.*期货/u);

    await assert.rejects(
      service.quote({ assetType: 'gold', symbol: 'GCZ6' }),
      (error: unknown): boolean => error instanceof MarketDataError
        && error.code === 'MARKET_DATA_INVALID_INPUT',
    );
    await assert.rejects(
      service.quote({ assetType: 'future', symbol: 'GC' }),
      (error: unknown): boolean => error instanceof MarketDataError
        && error.code === 'MARKET_DATA_INVALID_INPUT',
    );
  });

  test('normalizes a Massive futures snapshot and preserves the contract symbol', async () => {
    let requestedUrl = '';
    let authorization = '';
    const service = new MarketDataService({
      getConfig: () => testConfig(),
      now: () => fixedNow,
      fetch: async (input, init): Promise<Response> => {
        requestedUrl = String(input);
        authorization = new Headers(init?.headers).get('authorization') ?? '';
        return jsonResponse({
          status: 'OK',
          results: [{
            ticker: 'GCZ6', name: 'Gold Futures', market_status: 'open',
            session: {
              price: 2500.25, change: 5.25, change_percent: 0.21, volume: 1234,
              last_updated: 1_754_041_200_000_000_000,
            },
            last_quote: { bid: 2500.15, ask: 2500.35, last_updated: 1_754_041_200_000_000_000 },
            last_trade: { price: 2500.25, last_updated: 1_754_041_200_000_000_000 },
          }],
        });
      },
    });

    const quote = await service.quote({ assetType: 'future', symbol: 'gcz6' });

    const url = new URL(requestedUrl);
    assert.equal(url.pathname, '/futures/v1/snapshot');
    assert.equal(url.searchParams.get('ticker'), 'GCZ6');
    assert.equal(url.searchParams.get('apiKey'), null);
    assert.equal(authorization, 'Bearer massive-test-key');
    assert.equal(quote.source, 'massive');
    assert.equal(quote.assetType, 'future');
    assert.equal(quote.symbol, 'GCZ6');
    assert.equal(quote.instrumentType, 'future');
    assert.equal(quote.price, 2500.25);
    assert.equal(quote.bid, 2500.15);
    assert.equal(quote.ask, 2500.35);
    assert.equal(quote.freshness, 'unknown');
    assert.equal(quote.isDelayed, false);
    assert.match(quote.note, /合约月份/u);
  });

  test('normalizes Massive unified stock and crypto snapshots with header authentication', async () => {
    const requests: Array<{ url: string; authorization: string }> = [];
    const service = new MarketDataService({
      getConfig: () => testConfig({
        routes: { stock: 'massive', gold: 'twelvedata', future: 'massive', crypto: 'massive' },
      }),
      now: () => fixedNow,
      fetch: async (input, init): Promise<Response> => {
        const url = new URL(String(input));
        requests.push({ url: url.toString(), authorization: new Headers(init?.headers).get('authorization') ?? '' });
        const crypto = url.searchParams.get('type') === 'crypto';
        return jsonResponse({
          status: 'OK',
          results: [{
            ticker: crypto ? 'X:BTCUSD' : 'AAPL', name: crypto ? 'Bitcoin' : 'Apple Inc.',
            market_status: 'open',
            session: { price: crypto ? 40_100 : 200.5, change: 1, change_percent: 0.5, volume: 100 },
            last_quote: { bid: 200.4, ask: 200.6, timeframe: 'REAL-TIME', last_updated: 1_754_041_200_000_000_000 },
            last_trade: { price: crypto ? 40_100 : 200.5, timeframe: 'REAL-TIME', last_updated: 1_754_041_200_000_000_000 },
          }],
        });
      },
    });

    const stock = await service.quote({ assetType: 'stock', symbol: 'AAPL' });
    const crypto = await service.quote({ assetType: 'crypto', symbol: 'BTC' });
    assert.equal(stock.price, 200.5);
    assert.equal(stock.freshness, 'realtime');
    assert.equal(crypto.symbol, 'X:BTCUSD');
    assert.equal(crypto.price, 40_100);
    assert.equal(requests.length, 2);
    assert.ok(requests.every((request) => request.authorization === 'Bearer massive-test-key'));
    assert.ok(requests.every((request) => !request.url.includes('massive-test-key')));
  });

  test('normalizes a Binance crypto ticker without requiring an API key', async () => {
    let requestedUrl = '';
    const service = new MarketDataService({
      getConfig: () => testConfig(),
      now: () => fixedNow,
      fetch: async (input): Promise<Response> => {
        requestedUrl = String(input);
        return jsonResponse({
          symbol: 'BTCUSDT', priceChange: '100.00', priceChangePercent: '0.25',
          lastPrice: '40100.00', bidPrice: '40099.90', askPrice: '40100.10',
          volume: '123.4', closeTime: 1_754_041_200_000,
        });
      },
    });

    const quote = await service.quote({ assetType: 'crypto', symbol: 'btc/usdt' });

    const url = new URL(requestedUrl);
    assert.equal(url.pathname, '/api/v3/ticker/24hr');
    assert.equal(url.searchParams.get('symbol'), 'BTCUSDT');
    assert.equal(quote.source, 'binance');
    assert.equal(quote.symbol, 'BTCUSDT');
    assert.equal(quote.price, 40100);
    assert.equal(quote.bid, 40099.9);
    assert.equal(quote.ask, 40100.1);
    assert.equal(quote.freshness, 'realtime');
    assert.equal(quote.isDelayed, false);
  });

  test('normalizes bare crypto symbols for Twelve Data and USD pairs for Binance', async () => {
    let twelveDataUrl = '';
    const twelveData = new MarketDataService({
      getConfig: () => testConfig({ routes: { stock: 'twelvedata', gold: 'twelvedata', future: 'massive', crypto: 'twelvedata' } }),
      now: () => fixedNow,
      fetch: async (input): Promise<Response> => {
        twelveDataUrl = String(input);
        return jsonResponse({ symbol: 'BTC/USD', close: '40100', datetime: '2026-08-01T12:00:00Z' });
      },
    });
    await twelveData.quote({ assetType: 'crypto', symbol: 'BTC' });
    assert.equal(new URL(twelveDataUrl).searchParams.get('symbol'), 'BTC/USD');

    let binanceUrl = '';
    const binance = new MarketDataService({
      getConfig: () => testConfig(),
      now: () => fixedNow,
      fetch: async (input): Promise<Response> => {
        binanceUrl = String(input);
        return jsonResponse({ symbol: 'BTCUSDT', lastPrice: '40100', closeTime: 1_754_041_200_000 });
      },
    });
    const quote = await binance.quote({ assetType: 'crypto', symbol: 'BTC/USD' });
    assert.equal(new URL(binanceUrl).searchParams.get('symbol'), 'BTCUSDT');
    assert.equal(quote.currency, 'USDT');
  });

  test('fails closed when market data is disabled or the selected provider is not configured', async () => {
    const disabled = new MarketDataService({
      getConfig: () => testConfig({ enabled: false }),
      fetch: async (): Promise<Response> => jsonResponse({}),
    });
    await assert.rejects(
      disabled.quote({ assetType: 'stock', symbol: 'AAPL' }),
      (error: unknown): boolean => error instanceof MarketDataError && error.code === 'MARKET_DATA_DISABLED',
    );

    const missingProvider = new MarketDataService({
      getConfig: () => testConfig({
        routes: { stock: 'twelvedata', gold: 'twelvedata', future: 'massive', crypto: 'binance' },
        providers: {
          twelvedata: { enabled: false, baseUrl: 'https://api.twelvedata.com' },
          massive: { enabled: true, baseUrl: 'https://api.massive.com', apiKey: 'massive-test-key' },
          binance: { enabled: true, baseUrl: 'https://api.binance.com' },
        },
      }),
      fetch: async (): Promise<Response> => jsonResponse({}),
    });
    await assert.rejects(
      missingProvider.quote({ assetType: 'stock', symbol: 'AAPL' }),
      (error: unknown): boolean => error instanceof MarketDataError && error.code === 'MARKET_DATA_NOT_CONFIGURED',
    );
  });

  test('rejects unsupported provider/asset combinations before making a request', async () => {
    const service = new MarketDataService({
      getConfig: () => testConfig({
        routes: { stock: 'twelvedata', gold: 'twelvedata', future: 'twelvedata', crypto: 'binance' },
      }),
      fetch: async (): Promise<Response> => jsonResponse({}),
    });
    await assert.rejects(
      service.quote({ assetType: 'future', symbol: 'GCZ6' }),
      (error: unknown): boolean => error instanceof MarketDataError && error.code === 'MARKET_DATA_UNSUPPORTED',
    );
  });
});
