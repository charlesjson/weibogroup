export const MARKET_DATA_ASSET_TYPES = ['stock', 'gold', 'future', 'crypto'] as const;
export type MarketDataAssetType = (typeof MARKET_DATA_ASSET_TYPES)[number];

export const MARKET_DATA_PROVIDERS = ['twelvedata', 'massive', 'binance'] as const;
export type MarketDataProvider = (typeof MARKET_DATA_PROVIDERS)[number];

export const MARKET_DATA_ROUTE_PROVIDERS: Readonly<Record<MarketDataAssetType, readonly MarketDataProvider[]>> = {
  stock: ['twelvedata', 'massive'],
  gold: ['twelvedata'],
  future: ['massive'],
  crypto: ['twelvedata', 'massive', 'binance'],
};

export function isMarketDataRouteSupported(assetType: MarketDataAssetType, provider: MarketDataProvider): boolean {
  return MARKET_DATA_ROUTE_PROVIDERS[assetType].includes(provider);
}

export interface MarketDataProviderConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey?: string | null;
}

export type MarketDataProviderConfigs = Record<MarketDataProvider, MarketDataProviderConfig>;
export type MarketDataRoutes = Record<MarketDataAssetType, MarketDataProvider>;

export interface MarketDataConfig {
  enabled: boolean;
  requestTimeoutMs: number;
  maxResponseBytes: number;
  cacheTtlMs: number;
  routes: MarketDataRoutes;
  providers: MarketDataProviderConfigs;
}

export interface MarketDataProviderPatch {
  enabled?: boolean;
  baseUrl?: string;
  apiKey?: string | null;
}

export interface MarketDataSettingsPatch {
  enabled?: boolean;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  cacheTtlMs?: number;
  routes?: Partial<Record<MarketDataAssetType, MarketDataProvider>>;
  providers?: Partial<Record<MarketDataProvider, MarketDataProviderPatch>>;
}

export interface MarketQuoteRequest {
  assetType: MarketDataAssetType;
  symbol: string;
}

export type MarketDataFreshness = 'realtime' | 'delayed' | 'latest-available' | 'unknown';
export type MarketInstrumentType = 'stock' | 'spot' | 'future' | 'crypto';

export interface MarketQuote {
  source: MarketDataProvider;
  assetType: MarketDataAssetType;
  symbol: string;
  instrumentType: MarketInstrumentType;
  name: string | null;
  venue: string | null;
  currency: string | null;
  price: number;
  change: number | null;
  changePercent: number | null;
  bid: number | null;
  ask: number | null;
  volume: number | null;
  asOf: string;
  receivedAt: string;
  freshness: MarketDataFreshness;
  isDelayed: boolean;
  marketStatus: string | null;
  note: string;
}
