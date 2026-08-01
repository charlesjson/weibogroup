import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  MARKET_DATA_PROVIDERS,
  type MarketDataConfig,
  type MarketDataProvider,
  type MarketDataProviderConfig,
} from '../../market-data/types.js';
import { mergeMarketDataSettings } from '../../market-data/config.js';
import { MarketQuoteRequestError, parseMarketQuoteRequest } from '../../market-data/request.js';
import { MarketDataError, MarketDataService, type MarketQuoteProvider } from '../../market-data/service.js';
import type { ViewerContext } from '../context.js';
import { isAdministrator, requirePrincipal } from '../user-auth.js';
import { createApiError, registerContractRoute } from '../contracts/common.js';
import { resolveQueryRouteContract } from '../contracts/v1/routes.js';
import {
  getMarketDataSettingsContract,
  marketQuoteContract,
  type MarketQuoteQuery,
  type UpdateMarketDataSettingsBody,
  updateMarketDataSettingsContract,
} from '../contracts/market-data.js';

function maskApiKey(apiKey: string | null | undefined): string | null {
  const value: string = apiKey?.trim() ?? '';
  if (!value) return null;
  if (value.length <= 4) return '••••';
  if (value.length <= 8) return `${value.slice(0, 2)}…${value.slice(-2)}`;
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

function publicSettings(config: MarketDataConfig, updatedAt: number): Record<string, unknown> {
  const providers = Object.fromEntries(MARKET_DATA_PROVIDERS.map((provider: MarketDataProvider) => {
    const current: MarketDataProviderConfig = config.providers[provider];
    return [provider, {
      enabled: current.enabled,
      baseUrl: current.baseUrl,
      apiKeyConfigured: Boolean(current.apiKey),
      apiKeyHint: maskApiKey(current.apiKey),
    }];
  }));
  return {
    enabled: config.enabled,
    requestTimeoutMs: config.requestTimeoutMs,
    maxResponseBytes: config.maxResponseBytes,
    cacheTtlMs: config.cacheTtlMs,
    routes: config.routes,
    providers,
    updatedAt,
  };
}

class InvalidMarketDataSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidMarketDataSettingsError';
  }
}

function marketDataService(context: ViewerContext): MarketQuoteProvider {
  if (context.marketData) return context.marketData;
  return new MarketDataService({
    getConfig: async (): Promise<MarketDataConfig> => (
      await context.db.marketDataSettings.ensure(context.config.marketData)
    ).config,
  });
}

function quoteFailure(error: unknown): { statusCode: number; body: { code: string; error: string } } {
  if (error instanceof MarketDataError) return { statusCode: error.statusCode, body: createApiError(error.code, error.message) };
  return { statusCode: 502, body: createApiError('MARKET_DATA_PROVIDER_ERROR', 'Market data provider request failed') };
}

async function handleMarketQuote(
  context: ViewerContext,
  query: MarketQuoteQuery,
  reply: FastifyReply,
): Promise<unknown> {
  let normalizedQuery: MarketQuoteQuery;
  try {
    normalizedQuery = parseMarketQuoteRequest(query);
  } catch (error: unknown) {
    if (error instanceof MarketQuoteRequestError) {
      return reply.code(400).send(createApiError('MARKET_DATA_INVALID_INPUT', error.message));
    }
    throw error;
  }
  try {
    return await marketDataService(context).quote(normalizedQuery);
  } catch (error: unknown) {
    const failure = quoteFailure(error);
    return reply.code(failure.statusCode).send(failure.body);
  }
}

export function registerMarketDataRoutes(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute(app, getMarketDataSettingsContract, {}, async (request, reply) => {
    if (!isAdministrator(request)) return reply.code(403).send(createApiError('ADMINISTRATOR_REQUIRED', 'Administrator role is required'));
    const settings = await context.db.marketDataSettings.ensure(context.config.marketData);
    return publicSettings(settings.config, settings.updatedAt);
  });

  registerContractRoute<{ Body: UpdateMarketDataSettingsBody }>(app, updateMarketDataSettingsContract, {}, async (request, reply) => {
    if (!isAdministrator(request)) return reply.code(403).send(createApiError('ADMINISTRATOR_REQUIRED', 'Administrator role is required'));
    let saved: { config: MarketDataConfig; updatedAt: number };
    try {
      saved = await context.db.marketDataSettings.update(context.config.marketData, (current) => {
        const merged = mergeMarketDataSettings(current, request.body);
        if ('error' in merged) throw new InvalidMarketDataSettingsError(merged.error);
        return { enabled: merged.config.enabled, config: merged.config };
      });
    } catch (error: unknown) {
      if (error instanceof InvalidMarketDataSettingsError) {
        return reply.code(400).send(createApiError('INVALID_MARKET_DATA_SETTINGS', error.message));
      }
      throw error;
    }
    const actor = requirePrincipal(request);
    await context.db.auth.recordSecurityEvent({
      actorUserId: actor.userId,
      action: 'market-data.settings.update',
      detailJson: { enabled: saved.config.enabled, routes: saved.config.routes },
    });
    return publicSettings(saved.config, saved.updatedAt);
  });

  registerContractRoute<{ Querystring: MarketQuoteQuery }>(
    app,
    resolveQueryRouteContract('external', marketQuoteContract),
    { config: { apiTokenScope: 'api:read' } },
    async (request, reply) => handleMarketQuote(context, request.query, reply),
  );
  registerContractRoute<{ Querystring: MarketQuoteQuery }>(
    app,
    resolveQueryRouteContract('browser', marketQuoteContract),
    { hide: true },
    async (request, reply) => handleMarketQuote(context, request.query, reply),
  );
}
