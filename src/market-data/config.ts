import {
  MARKET_DATA_ASSET_TYPES,
  MARKET_DATA_PROVIDERS,
  isMarketDataRouteSupported,
  type MarketDataConfig,
  type MarketDataProvider,
  type MarketDataProviderConfig,
  type MarketDataSettingsPatch,
} from './types.js';

type RawRecord = Record<string, unknown>;
type Environment = Readonly<Record<string, string | undefined>>;

const DEFAULT_MARKET_DATA_TIMEOUT_MS = 5_000;
const DEFAULT_MARKET_DATA_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_MARKET_DATA_CACHE_TTL_MS = 10_000;

const DEFAULT_BASE_URLS: Readonly<Record<MarketDataProvider, string>> = {
  twelvedata: 'https://api.twelvedata.com',
  massive: 'https://api.massive.com',
  binance: 'https://api.binance.com',
};

const API_KEY_ENVIRONMENTS: Readonly<Record<MarketDataProvider, readonly string[]>> = {
  twelvedata: ['TWELVE_DATA_API_KEY', 'TWELVEDATA_API_KEY'],
  massive: ['MASSIVE_API_KEY', 'POLYGON_API_KEY'],
  binance: ['BINANCE_API_KEY'],
};

const BASE_URL_ENVIRONMENTS: Readonly<Record<MarketDataProvider, string>> = {
  twelvedata: 'TWELVE_DATA_BASE_URL',
  massive: 'MASSIVE_BASE_URL',
  binance: 'BINANCE_BASE_URL',
};

function asRecord(value: unknown): RawRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as RawRecord : {};
}

function stringSetting(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parseBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === true || value === 1 || value === 'true' || value === '1') return true;
  if (value === false || value === 0 || value === 'false' || value === '0') return false;
  throw new Error(`${name} must be one of true, false, 1, or 0`);
}

function parseBoundedInteger(value: unknown, name: string, fallback: number, minimum: number, maximum: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed: number = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return parsed;
}

export function normalizeMarketDataBaseUrl(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an HTTP(S) URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${name} must be an HTTP(S) URL`);
  if (url.username || url.password || url.search || url.hash) throw new Error(`${name} must not contain credentials, query parameters, or a fragment`);
  return url.toString().replace(/\/$/u, '');
}

function providerEnabledDefault(provider: MarketDataProvider, apiKey: string | undefined): boolean {
  return provider !== 'binance' && Boolean(apiKey);
}

export function loadMarketDataConfig(rawValue: unknown, environment: Environment = process.env): MarketDataConfig {
  const raw: RawRecord = asRecord(rawValue);
  const enabled: boolean = parseBoolean(
    environment.MARKET_DATA_ENABLED !== undefined ? environment.MARKET_DATA_ENABLED : raw.enabled,
    'MARKET_DATA_ENABLED',
  ) ?? false;
  const providersRaw: RawRecord = asRecord(raw.providers);
  const providers = {} as MarketDataConfig['providers'];
  for (const provider of MARKET_DATA_PROVIDERS) {
    const rawProvider: RawRecord = asRecord(providersRaw[provider]);
    const apiKey: string | undefined = API_KEY_ENVIRONMENTS[provider]
      .map((name: string): string | undefined => environment[name]?.trim())
      .find((value: string | undefined): value is string => Boolean(value))
      ?? stringSetting(rawProvider.apiKey);
    const baseUrl: string = normalizeMarketDataBaseUrl(
      environment[BASE_URL_ENVIRONMENTS[provider]]?.trim()
        || stringSetting(rawProvider.baseUrl)
        || DEFAULT_BASE_URLS[provider],
      `marketData.providers.${provider}.baseUrl`,
    );
    providers[provider] = {
      enabled: parseBoolean(rawProvider.enabled, `marketData.providers.${provider}.enabled`)
        ?? providerEnabledDefault(provider, apiKey),
      baseUrl,
      ...(apiKey ? { apiKey } : {}),
    } satisfies MarketDataProviderConfig;
  }

  const defaultRoutes: MarketDataConfig['routes'] = {
    stock: 'twelvedata',
    gold: 'twelvedata',
    future: 'massive',
    crypto: 'binance',
  };
  const routesRaw: RawRecord = asRecord(raw.routes);
  const routes = { ...defaultRoutes };
  for (const assetType of MARKET_DATA_ASSET_TYPES) {
    const candidate: unknown = routesRaw[assetType];
    if (candidate === undefined) continue;
    if (!MARKET_DATA_PROVIDERS.includes(candidate as MarketDataProvider)
      || !isMarketDataRouteSupported(assetType, candidate as MarketDataProvider)) {
      throw new Error(`marketData.routes.${assetType} must be a supported market data provider`);
    }
    routes[assetType] = candidate as MarketDataProvider;
  }

  return {
    enabled,
    requestTimeoutMs: parseBoundedInteger(
      environment.MARKET_DATA_REQUEST_TIMEOUT_MS ?? raw.requestTimeoutMs,
      'marketData.requestTimeoutMs', DEFAULT_MARKET_DATA_TIMEOUT_MS, 500, 30_000,
    ),
    maxResponseBytes: parseBoundedInteger(
      environment.MARKET_DATA_MAX_RESPONSE_BYTES ?? raw.maxResponseBytes,
      'marketData.maxResponseBytes', DEFAULT_MARKET_DATA_RESPONSE_BYTES, 16 * 1024, 4 * 1024 * 1024,
    ),
    cacheTtlMs: parseBoundedInteger(
      environment.MARKET_DATA_CACHE_TTL_MS ?? raw.cacheTtlMs,
      'marketData.cacheTtlMs', DEFAULT_MARKET_DATA_CACHE_TTL_MS, 0, 60_000,
    ),
    routes,
    providers,
  };
}

export function mergeMarketDataSettings(
  current: MarketDataConfig,
  patch: MarketDataSettingsPatch,
): { config: MarketDataConfig } | { error: string } {
  const providers = { ...current.providers };
  for (const provider of MARKET_DATA_PROVIDERS) {
    const providerPatch = patch.providers?.[provider];
    if (!providerPatch) continue;
    const currentProvider: MarketDataProviderConfig = providers[provider];
    const baseUrl: string = providerPatch.baseUrl?.trim() || currentProvider.baseUrl;
    let normalizedBaseUrl: string;
    try {
      normalizedBaseUrl = normalizeMarketDataBaseUrl(baseUrl, `${provider}.baseUrl`);
    } catch {
      return { error: `${provider}.baseUrl must be a valid HTTP(S) URL without credentials` };
    }
    const clearApiKey: boolean = providerPatch.apiKey === null;
    const preserveClearedApiKey: boolean = providerPatch.apiKey === undefined && currentProvider.apiKey === null;
    const apiKey: string | null | undefined = clearApiKey
      ? null
      : providerPatch.apiKey?.trim() || currentProvider.apiKey;
    providers[provider] = {
      enabled: providerPatch.enabled ?? currentProvider.enabled,
      baseUrl: normalizedBaseUrl,
      ...(clearApiKey || preserveClearedApiKey ? { apiKey: null } : apiKey ? { apiKey } : {}),
    };
  }
  const routes = { ...current.routes, ...(patch.routes ?? {}) };
  for (const [assetType, provider] of Object.entries(routes)) {
    if (!isMarketDataRouteSupported(assetType as keyof typeof current.routes, provider)) {
      return { error: `${assetType} does not support the selected market data provider` };
    }
  }
  return {
    config: {
      ...current,
      enabled: patch.enabled ?? current.enabled,
      requestTimeoutMs: patch.requestTimeoutMs ?? current.requestTimeoutMs,
      maxResponseBytes: patch.maxResponseBytes ?? current.maxResponseBytes,
      cacheTtlMs: patch.cacheTtlMs ?? current.cacheTtlMs,
      routes,
      providers,
    },
  };
}

export function normalizeStoredMarketDataConfig(value: unknown, fallback: MarketDataConfig): MarketDataConfig {
  const raw: RawRecord = asRecord(value);
  const rawProviders: RawRecord = asRecord(raw.providers);
  const providers = { ...fallback.providers };
  for (const provider of MARKET_DATA_PROVIDERS) {
    const candidate: RawRecord = asRecord(rawProviders[provider]);
    const current: MarketDataProviderConfig = fallback.providers[provider];
    const hasStoredApiKey: boolean = Object.prototype.hasOwnProperty.call(candidate, 'apiKey');
    providers[provider] = {
      enabled: typeof candidate.enabled === 'boolean' ? candidate.enabled : current.enabled,
      baseUrl: typeof candidate.baseUrl === 'string' ? candidate.baseUrl : current.baseUrl,
      ...(hasStoredApiKey
        ? (typeof candidate.apiKey === 'string' && candidate.apiKey.trim()
          ? { apiKey: candidate.apiKey.trim() }
          : { apiKey: null })
        : current.apiKey ? { apiKey: current.apiKey } : {}),
    };
  }
  const routes = { ...fallback.routes };
  const rawRoutes: RawRecord = asRecord(raw.routes);
  for (const assetType of MARKET_DATA_ASSET_TYPES) {
    const candidate: unknown = rawRoutes[assetType];
    if (typeof candidate === 'string'
      && MARKET_DATA_PROVIDERS.includes(candidate as MarketDataProvider)
      && isMarketDataRouteSupported(assetType, candidate as MarketDataProvider)) {
      routes[assetType] = candidate as MarketDataProvider;
    }
  }
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : fallback.enabled,
    requestTimeoutMs: typeof raw.requestTimeoutMs === 'number' ? raw.requestTimeoutMs : fallback.requestTimeoutMs,
    maxResponseBytes: typeof raw.maxResponseBytes === 'number' ? raw.maxResponseBytes : fallback.maxResponseBytes,
    cacheTtlMs: typeof raw.cacheTtlMs === 'number' ? raw.cacheTtlMs : fallback.cacheTtlMs,
    routes,
    providers,
  };
}
