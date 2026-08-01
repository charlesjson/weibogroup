import { boundedFetch, BoundedFetchError } from '../http/bounded-fetch.js';
import type {
  MarketDataAssetType,
  MarketDataConfig,
  MarketDataFreshness,
  MarketDataProvider,
  MarketDataProviderConfig,
  MarketQuote,
  MarketQuoteRequest,
} from './types.js';
import { isMarketDataRouteSupported } from './types.js';

export type MarketDataErrorCode =
  | 'MARKET_DATA_DISABLED'
  | 'MARKET_DATA_NOT_CONFIGURED'
  | 'MARKET_DATA_UNSUPPORTED'
  | 'MARKET_DATA_INVALID_INPUT'
  | 'MARKET_DATA_TIMEOUT'
  | 'MARKET_DATA_RESPONSE_TOO_LARGE'
  | 'MARKET_DATA_RATE_LIMITED'
  | 'MARKET_DATA_AUTH_FAILED'
  | 'MARKET_DATA_PROVIDER_ERROR'
  | 'MARKET_DATA_INVALID_RESPONSE';

export class MarketDataError extends Error {
  constructor(
    readonly code: MarketDataErrorCode,
    message: string,
    readonly statusCode: number = 502,
  ) {
    super(message);
    this.name = 'MarketDataError';
  }
}

export interface MarketDataServiceOptions {
  getConfig: () => MarketDataConfig | Promise<MarketDataConfig>;
  fetch?: typeof fetch;
  now?: () => Date;
}

export interface MarketQuoteProvider {
  quote(input: MarketQuoteRequest): Promise<MarketQuote>;
}

interface CacheEntry {
  expiresAt: number;
  value: MarketQuote;
}

interface MarketQuoteAdapterContext {
  provider: MarketDataProviderConfig;
  config: MarketDataConfig;
  input: MarketQuoteRequest;
  symbol: string;
  receivedAt: string;
  fetchImpl: typeof fetch;
}

type MarketQuoteAdapter = (context: MarketQuoteAdapterContext) => Promise<MarketQuote>;

const MAX_MARKET_DATA_CACHE_ENTRIES = 512;

interface RawRecord {
  [key: string]: unknown;
}

function isRecord(value: unknown): value is RawRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function numberValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function requiredNumber(value: unknown, field: string): number {
  const parsed = numberValue(value);
  if (parsed === null) throw new MarketDataError('MARKET_DATA_INVALID_RESPONSE', `Market data response has no valid ${field}`);
  return parsed;
}

function normalizedSymbol(assetType: MarketDataAssetType, rawSymbol: string): string {
  const symbol: string = rawSymbol.trim().toUpperCase();
  if (!symbol || symbol.length > 64 || !/^[A-Z0-9][A-Z0-9._:/-]*$/u.test(symbol)) {
    throw new MarketDataError('MARKET_DATA_INVALID_INPUT', 'symbol must contain only letters, numbers, dot, colon, slash, dash, or underscore', 400);
  }
  if (assetType === 'gold') {
    if (['GOLD', 'XAU', 'XAUUSD', 'XAU/USD'].includes(symbol)) return 'XAU/USD';
    throw new MarketDataError('MARKET_DATA_INVALID_INPUT', 'gold quotes require the XAU/USD spot symbol', 400);
  }
  if (assetType === 'future' && !/^[A-Z0-9][A-Z0-9._:/-]*[FGHJKMNQUVXZ]\d{1,2}$/u.test(symbol)) {
    throw new MarketDataError('MARKET_DATA_INVALID_INPUT', 'future quotes require a contract symbol with a month code and expiry year, for example GCZ6', 400);
  }
  return symbol;
}

function providerUrl(baseUrl: string, pathname: string, query: Record<string, string>): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new MarketDataError('MARKET_DATA_PROVIDER_ERROR', 'Market data provider URL is invalid', 500);
  }
  const basePath: string = url.pathname.replace(/\/+$/u, '');
  url.pathname = `${basePath}/${pathname.replace(/^\/+/, '')}`;
  url.search = '';
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url;
}

function isoTime(value: unknown, fallback: string): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const milliseconds: number = value > 100_000_000_000_000_000
      ? value / 1_000_000
      : value > 100_000_000_000_000
        ? value / 1_000
        : value > 10_000_000_000
          ? value
          : value * 1000;
    const parsed = new Date(milliseconds);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return fallback;
}

function extractRows(body: unknown): RawRecord[] {
  if (!isRecord(body)) throw new MarketDataError('MARKET_DATA_INVALID_RESPONSE', 'Market data provider returned a non-object response');
  if (Array.isArray(body.results)) {
    const rows: RawRecord[] = body.results.filter(isRecord);
    if (rows.length > 0) return rows;
  }
  return [body];
}

function providerErrorForStatus(status: number): MarketDataError {
  if (status === 401 || status === 403) return new MarketDataError('MARKET_DATA_AUTH_FAILED', 'Market data provider rejected the configured API Key', 502);
  if (status === 429) return new MarketDataError('MARKET_DATA_RATE_LIMITED', 'Market data provider rate limit reached', 429);
  return new MarketDataError('MARKET_DATA_PROVIDER_ERROR', `Market data provider returned HTTP ${status}`, status >= 500 ? 503 : 502);
}

async function fetchJson(
  url: URL,
  headers: Record<string, string>,
  config: MarketDataConfig,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  let response: Response;
  let responseText: string;
  try {
    ({ response, responseText } = await boundedFetch(url, { method: 'GET', headers }, {
      timeoutMs: config.requestTimeoutMs,
      maxResponseBytes: config.maxResponseBytes,
      fetch: fetchImpl,
    }));
  } catch (error: unknown) {
    if (error instanceof BoundedFetchError) {
      if (error.kind === 'timeout') throw new MarketDataError('MARKET_DATA_TIMEOUT', 'Market data provider request timed out', 504);
      if (error.kind === 'response_too_large') throw new MarketDataError('MARKET_DATA_RESPONSE_TOO_LARGE', 'Market data provider response was too large', 502);
      throw new MarketDataError('MARKET_DATA_PROVIDER_ERROR', 'Market data provider request failed', 502);
    }
    throw new MarketDataError('MARKET_DATA_PROVIDER_ERROR', 'Market data provider request failed', 502);
  }
  if (!response.ok) throw providerErrorForStatus(response.status);
  let body: unknown;
  try {
    body = JSON.parse(responseText) as unknown;
  } catch {
    throw new MarketDataError('MARKET_DATA_INVALID_RESPONSE', 'Market data provider returned invalid JSON');
  }
  if (isRecord(body) && (body.status === 'error' || body.error !== undefined || body.code !== undefined)) {
    throw new MarketDataError('MARKET_DATA_PROVIDER_ERROR', 'Market data provider returned an error');
  }
  return body;
}

function commonQuote(input: {
  source: MarketDataProvider;
  assetType: MarketDataAssetType;
  symbol: string;
  instrumentType: MarketQuote['instrumentType'];
  name?: unknown;
  venue?: unknown;
  currency?: unknown;
  price: unknown;
  change?: unknown;
  changePercent?: unknown;
  bid?: unknown;
  ask?: unknown;
  volume?: unknown;
  asOf?: unknown;
  receivedAt: string;
  freshness: MarketDataFreshness;
  marketStatus?: unknown;
  note: string;
}): MarketQuote {
  return {
    source: input.source,
    assetType: input.assetType,
    symbol: input.symbol,
    instrumentType: input.instrumentType,
    name: stringValue(input.name),
    venue: stringValue(input.venue),
    currency: stringValue(input.currency),
    price: requiredNumber(input.price, 'price'),
    change: numberValue(input.change),
    changePercent: numberValue(input.changePercent),
    bid: numberValue(input.bid),
    ask: numberValue(input.ask),
    volume: numberValue(input.volume),
    asOf: isoTime(input.asOf, input.receivedAt),
    receivedAt: input.receivedAt,
    freshness: input.freshness,
    isDelayed: input.freshness === 'delayed' || input.freshness === 'latest-available',
    marketStatus: stringValue(input.marketStatus),
    note: input.note,
  };
}

function twelveDataSymbol(assetType: MarketDataAssetType, symbol: string): string {
  if (assetType === 'crypto' && !symbol.includes('/')) {
    if (/^[A-Z]{3,10}(?:USD|USDT|USDC)$/u.test(symbol)) {
      const quote = symbol.endsWith('USDT') ? 'USDT' : symbol.endsWith('USDC') ? 'USDC' : 'USD';
      return `${symbol.slice(0, -quote.length)}/${quote}`;
    }
    return `${symbol}/USD`;
  }
  return symbol;
}

async function twelveDataQuote(
  context: MarketQuoteAdapterContext,
): Promise<MarketQuote> {
  const { provider, config, input, symbol, receivedAt, fetchImpl } = context;
  if (input.assetType === 'future') throw new MarketDataError('MARKET_DATA_UNSUPPORTED', 'Twelve Data is not configured as a futures provider', 400);
  const url = providerUrl(provider.baseUrl, 'quote', { symbol: twelveDataSymbol(input.assetType, symbol) });
  const body: unknown = await fetchJson(url, { authorization: `apikey ${provider.apiKey ?? ''}` }, config, fetchImpl);
  if (!isRecord(body)) throw new MarketDataError('MARKET_DATA_INVALID_RESPONSE', 'Twelve Data returned an invalid quote');
  return commonQuote({
    source: 'twelvedata',
    assetType: input.assetType,
    symbol: stringValue(body.symbol) ?? symbol,
    instrumentType: input.assetType === 'gold' ? 'spot' : input.assetType,
    name: body.name,
    venue: body.exchange,
    currency: body.currency,
    price: body.close ?? body.price,
    change: body.change,
    changePercent: body.percent_change,
    volume: body.volume,
    asOf: body.datetime,
    receivedAt,
    freshness: 'latest-available',
    marketStatus: body.is_market_open === true ? 'open' : body.is_market_open === false ? 'closed' : undefined,
    note: input.assetType === 'gold'
      ? '行情来自 Twelve Data，XAU/USD 是现货/OTC 报价，不是 LBMA 基准价或期货；可能受账户套餐延迟影响，不构成投资建议。'
      : '行情来自 Twelve Data，可能受账户套餐延迟影响；不构成投资建议。',
  });
}

function massiveSymbol(assetType: MarketDataAssetType, symbol: string): string {
  if (assetType === 'crypto' && !symbol.startsWith('X:')) {
    const compact = symbol.replace('/', '');
    if (/^[A-Z]{3,10}(?:USD|USDT|USDC)$/u.test(compact)) return `X:${compact.replace(/USDT$|USDC$/u, 'USD')}`;
    return `X:${compact}USD`;
  }
  return symbol;
}

async function massiveQuote(
  context: MarketQuoteAdapterContext,
): Promise<MarketQuote> {
  const { provider, config, input, symbol, receivedAt, fetchImpl } = context;
  const isFuture: boolean = input.assetType === 'future';
  const providerSymbol: string = isFuture ? symbol : massiveSymbol(input.assetType, symbol);
  const url = providerUrl(provider.baseUrl, isFuture ? 'futures/v1/snapshot' : 'v3/snapshot', {
    ticker: providerSymbol,
    ...(isFuture ? {} : { type: input.assetType === 'crypto' ? 'crypto' : 'stocks' }),
  });
  const body: unknown = await fetchJson(url, { authorization: `Bearer ${provider.apiKey ?? ''}` }, config, fetchImpl);
  const row: RawRecord | undefined = extractRows(body)[0];
  if (!row) throw new MarketDataError('MARKET_DATA_INVALID_RESPONSE', 'Massive returned no quote for the requested symbol');
  const session: RawRecord = isRecord(row.session) ? row.session : {};
  const trade: RawRecord = isRecord(row.last_trade) ? row.last_trade : {};
  const lastQuote: RawRecord = isRecord(row.last_quote) ? row.last_quote : {};
  const lastMinute: RawRecord = isRecord(row.last_minute) ? row.last_minute : {};
  const freshness: MarketDataFreshness = [trade, lastQuote]
    .some((item: RawRecord): boolean => stringValue(item.timeframe)?.toUpperCase() === 'REAL-TIME')
    ? 'realtime'
    : trade.price !== undefined || session.price !== undefined || lastMinute.close !== undefined ? 'unknown' : 'latest-available';
  return commonQuote({
    source: 'massive',
    assetType: input.assetType,
    symbol: stringValue(row.ticker) ?? providerSymbol,
    instrumentType: isFuture
      ? 'future'
      : input.assetType === 'gold'
        ? 'spot'
        : input.assetType,
    name: row.name,
    venue: row.exchange,
    currency: row.currency ?? 'USD',
    price: trade.price ?? session.price ?? session.close,
    change: session.change,
    changePercent: session.change_percent,
    bid: lastQuote.bid ?? lastQuote.bid_price,
    ask: lastQuote.ask ?? lastQuote.ask_price,
    volume: session.volume ?? lastMinute.volume,
    asOf: trade.participant_timestamp ?? trade.last_updated ?? lastQuote.last_updated ?? session.last_updated ?? lastMinute.last_updated,
    receivedAt,
    freshness,
    marketStatus: row.market_status,
    note: isFuture
      ? '行情来自 Massive 期货快照；请确认合约月份、交易所和数据权限，不构成投资建议。'
      : '行情来自 Massive 快照，实时性取决于账户套餐和数据许可；不构成投资建议。',
  });
}

function binanceSymbol(symbol: string): string {
  const compact: string = symbol.replace('/', '');
  const match: RegExpMatchArray | null = compact.match(/^([A-Z]{3,12})(USDT|USDC|BUSD|USD)$/u);
  if (match) return `${match[1]}${match[2] === 'USD' ? 'USDT' : match[2]}`;
  return `${compact}USDT`;
}

async function binanceQuote(
  context: MarketQuoteAdapterContext,
): Promise<MarketQuote> {
  const { provider, config, input, symbol, receivedAt, fetchImpl } = context;
  if (input.assetType !== 'crypto') throw new MarketDataError('MARKET_DATA_UNSUPPORTED', 'Binance provider supports crypto assets only', 400);
  const providerSymbol: string = binanceSymbol(symbol);
  const url = providerUrl(provider.baseUrl, 'api/v3/ticker/24hr', { symbol: providerSymbol });
  const body: unknown = await fetchJson(url, {}, config, fetchImpl);
  if (!isRecord(body)) throw new MarketDataError('MARKET_DATA_INVALID_RESPONSE', 'Binance returned an invalid quote');
  const currency: string | null = providerSymbol.endsWith('USDT')
    ? 'USDT'
    : providerSymbol.endsWith('USDC')
      ? 'USDC'
      : providerSymbol.endsWith('BUSD')
        ? 'BUSD'
        : null;
  return commonQuote({
    source: 'binance',
    assetType: 'crypto',
    symbol: stringValue(body.symbol) ?? providerSymbol,
    instrumentType: 'crypto',
    name: null,
    venue: 'Binance Spot',
    currency,
    price: body.lastPrice,
    change: body.priceChange,
    changePercent: body.priceChangePercent,
    bid: body.bidPrice,
    ask: body.askPrice,
    volume: body.volume,
    asOf: body.closeTime,
    receivedAt,
    freshness: 'realtime',
    marketStatus: 'open',
    note: '行情来自 Binance 现货 24 小时快照，价格不是投资建议或任何其他交易所的可成交报价。',
  });
}

const MARKET_QUOTE_ADAPTERS: Readonly<Record<MarketDataProvider, MarketQuoteAdapter>> = {
  twelvedata: twelveDataQuote,
  massive: massiveQuote,
  binance: binanceQuote,
};

export class MarketDataService implements MarketQuoteProvider {
  private readonly cache: Map<string, CacheEntry> = new Map();
  private readonly inFlight: Map<string, Promise<MarketQuote>> = new Map();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly options: MarketDataServiceOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  private pruneCache(nowMs: number): void {
    for (const [key, entry] of this.cache) {
      if (entry.expiresAt <= nowMs) this.cache.delete(key);
    }
    while (this.cache.size >= MAX_MARKET_DATA_CACHE_ENTRIES) {
      const oldestKey: string | undefined = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }

  async quote(input: MarketQuoteRequest): Promise<MarketQuote> {
    const config: MarketDataConfig = await this.options.getConfig();
    if (!config.enabled) throw new MarketDataError('MARKET_DATA_DISABLED', 'Market data tools are disabled', 503);
    const symbol: string = normalizedSymbol(input.assetType, input.symbol);
    const providerName: MarketDataProvider = config.routes[input.assetType];
    const provider: MarketDataProviderConfig = config.providers[providerName];
    if (!provider?.enabled || (providerName !== 'binance' && !provider.apiKey)) {
      throw new MarketDataError('MARKET_DATA_NOT_CONFIGURED', `Market data provider ${providerName} is not configured`, 503);
    }
    if (!isMarketDataRouteSupported(input.assetType, providerName)) {
      throw new MarketDataError('MARKET_DATA_UNSUPPORTED', `${providerName} does not support ${input.assetType} quotes`, 400);
    }
    const cacheKey: string = `${providerName}:${provider.baseUrl}:${input.assetType}:${symbol}`;
    const nowMs: number = this.now().getTime();
    this.pruneCache(nowMs);
    const cached: CacheEntry | undefined = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) return cached.value;
    const existing = this.inFlight.get(cacheKey);
    if (existing) return existing;
    const receivedAt: string = this.now().toISOString();
    const request: Promise<MarketQuote> = MARKET_QUOTE_ADAPTERS[providerName]({
      provider, config, input, symbol, receivedAt, fetchImpl: this.fetchImpl,
    })
      .then((value: MarketQuote): MarketQuote => {
        this.pruneCache(this.now().getTime());
        this.cache.set(cacheKey, { expiresAt: this.now().getTime() + Math.max(0, config.cacheTtlMs), value });
        return value;
      })
      .finally((): void => { this.inFlight.delete(cacheKey); });
    this.inFlight.set(cacheKey, request);
    return request;
  }
}
