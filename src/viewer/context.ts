import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import type { AppConfig } from '../config.js';
import type { ChatDatabase } from '../db/index.js';
import type { AssetCache } from './services/asset-cache.js';
import type { SemanticSearchService } from '../semantic-search/service.js';
import type { AuthRateLimiter } from '../auth/rate-limiter.js';

export interface ViewerContext {
  app: FastifyInstance;
  config: AppConfig;
  db: ChatDatabase;
  assetCache: AssetCache;
  semanticSearch: SemanticSearchService;
  authRateLimiter?: AuthRateLimiter;
  publicDir: string;
  websocketClients: Set<WebSocket>;
}
