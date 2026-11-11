import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import type { AppConfig } from '../config.js';
import type { ChatDatabase } from '../db/index.js';
import type { AssetCache } from './services/asset-cache.js';
import type { SemanticSearchService } from '../semantic-search/service.js';
import type { AuthRateLimiter } from '../auth/rate-limiter.js';
import type { MarketQuoteProvider } from '../market-data/service.js';
import type { LazycatOidc } from '../auth/lazycat-oidc.js';
import type { ExportService } from './services/export-service.js';

export interface ViewerContext {
  app: FastifyInstance;
  config: AppConfig;
  db: ChatDatabase;
  assetCache: AssetCache;
  semanticSearch: SemanticSearchService;
  authRateLimiter?: AuthRateLimiter;
  lazycatOidc?: LazycatOidc;
  marketData?: MarketQuoteProvider;
  publicDir: string;
  exportJobsDir?: string;
  exportService?: ExportService;
  websocketClients: Set<WebSocket>;
}
