import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import type { AuthRateLimiter } from '../../auth/rate-limiter.js';
import type { MarketQuoteProvider } from '../../market-data/service.js';
import type { SemanticSearchService } from '../../semantic-search/service.js';

/**
 * Runtime dependencies shared by HTTP, schedules and notification workers.
 * Keeping this port independent of Fastify lets background adapters submit
 * and execute analysis without constructing a fake web application.
 */
export interface AiAnalysisContext {
  config: AppConfig;
  db: ChatDatabase;
  semanticSearch: SemanticSearchService;
  authRateLimiter?: AuthRateLimiter;
  marketData?: MarketQuoteProvider;
}
