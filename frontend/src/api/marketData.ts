import { fetchJson } from '../utils/api';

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

export interface MarketDataProviderResponse {
  enabled: boolean;
  baseUrl: string;
  apiKeyConfigured: boolean;
  apiKeyHint: string | null;
}

export type MarketDataProvidersResponse = Record<MarketDataProvider, MarketDataProviderResponse>;
export type MarketDataRoutesResponse = Record<MarketDataAssetType, MarketDataProvider>;

export interface MarketDataSettingsResponse {
  enabled: boolean;
  requestTimeoutMs: number;
  maxResponseBytes: number;
  cacheTtlMs: number;
  routes: MarketDataRoutesResponse;
  providers: MarketDataProvidersResponse;
  updatedAt: number;
}

export interface MarketDataProviderPatch {
  enabled?: boolean;
  baseUrl?: string;
  apiKey?: string | null;
}

export interface UpdateMarketDataSettingsInput {
  enabled?: boolean;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  cacheTtlMs?: number;
  routes?: Partial<MarketDataRoutesResponse>;
  providers?: Partial<Record<MarketDataProvider, MarketDataProviderPatch>>;
}

export async function getMarketDataSettings(): Promise<MarketDataSettingsResponse> {
  return fetchJson<MarketDataSettingsResponse>('/api/admin/market-data-settings');
}

export async function updateMarketDataSettings(input: UpdateMarketDataSettingsInput): Promise<MarketDataSettingsResponse> {
  return fetchJson<MarketDataSettingsResponse>('/api/admin/market-data-settings', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
}
