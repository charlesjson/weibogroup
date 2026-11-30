import { join } from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import fastifyWebsocket from '@fastify/websocket';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { createAssetCache } from '../viewer/services/asset-cache.js';
import { registerApiRoutes } from '../viewer/routes/api.js';
import { registerStaticRoutes } from '../viewer/routes/static.js';
import type { ViewerContext } from '../viewer/context.js';
import { createRealtimeBroadcaster } from '../viewer/ws/realtime.js';
import { registerRealtimeRoutes } from '../viewer/ws/routes.js';
import { createOpenApiOptions } from '../viewer/openapi.js';
import { connectionLogTarget, databaseLogTarget } from '../utils/connection-string.js';
import { SemanticSearchService } from '../semantic-search/service.js';
import { createAuthRateLimiter } from '../auth/rate-limiter.js';
import { createLazycatOidc } from '../auth/lazycat-oidc.js';
import { createWorkerRpcClient } from '../worker-rpc/client.js';
import type { FastifyInstance } from 'fastify';

export async function startViewer(): Promise<void> {
  const config: ReturnType<typeof loadConfig> = loadConfig();
  rootLogger.info({ db: databaseLogTarget(config.databaseUrl), port: config.webPort }, 'viewer starting');

  const app = Fastify({
    logger: false,
    // The supported deployment has exactly one reverse proxy (Nginx). Trusting
    // an arbitrary forwarded chain would let a client spoof request.ip and
    // bypass the authentication rate limiter by prepending X-Forwarded-For.
    trustProxy: 1,
    // Unknown fields must fail validation rather than being silently removed;
    // silent query typos are especially dangerous when an AI builds filters.
    ajv: { customOptions: { removeAdditional: false } },
    // Base64-encoded images can be ~33% larger than the raw bytes; the 25 MiB
    // image limit produces payloads up to ~35 MiB. The default 1 MiB would
    // reject even modest images.
    bodyLimit: 35 * 1024 * 1024,
  }) satisfies FastifyInstance;
  const db: ChatDatabase = await ChatDatabase.open(config.databaseUrl);
  const workerRpc: ReturnType<typeof createWorkerRpcClient> = createWorkerRpcClient();
  const semanticSearch: SemanticSearchService = new SemanticSearchService(
    db,
    config.semanticSearch,
    undefined,
    workerRpc,
  );
  semanticSearch.start();
  const authRateLimiter: Awaited<ReturnType<typeof createAuthRateLimiter>> = await createAuthRateLimiter(
    config.redisUrl,
    config.redisConnectTimeoutMs,
  );

  rootLogger.info(
    {
      redisUrl: config.redisUrl ? connectionLogTarget(config.redisUrl) : '(db polling fallback)',
    },
    'initialising asset cache',
  );
  const assetCache: Awaited<ReturnType<typeof createAssetCache>> = await createAssetCache(
    db,
    config.redisUrl,
    config.redisConnectTimeoutMs,
  );
  rootLogger.info('asset cache ready');

  // Evict stale entries on startup, then daily
  assetCache.evictExpired();
  const evictInterval: NodeJS.Timeout = setInterval(() => assetCache.evictExpired(), 24 * 60 * 60 * 1000);
  const pruneSessions = (): void => {
    const cutoff: number = Math.floor(Date.now() / 1000) - 30 * 24 * 60 * 60;
    void db.auth.pruneSessions(cutoff).catch((error: unknown) => {
      rootLogger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'session pruning failed',
      );
    });
  };
  pruneSessions();
  const sessionPruneInterval: NodeJS.Timeout = setInterval(pruneSessions, 24 * 60 * 60 * 1000);

  const context: ViewerContext = {
    app,
    config,
    db,
    assetCache,
    semanticSearch,
    authRateLimiter,
    lazycatOidc:
      process.env.WEIBOGROUP_EDITION === 'standalone' ? undefined : createLazycatOidc(config.publicBaseUrl),
    publicDir: join(process.cwd(), 'public'),
    websocketClients: new Set(),
  };

  // OpenAPI must be registered before the route modules so the external
  // /api/v1 contract is captured from its JSON schemas. UI lives at /api/docs.
  await app.register(fastifySwagger, createOpenApiOptions());
  await app.register(fastifySwaggerUi, {
    routePrefix: '/api/docs',
    uiConfig: { docExpansion: 'list', deepLinking: true },
  });

  await app.register(fastifyWebsocket, { options: { maxPayload: 4096 } });
  // Page authentication must be installed before @fastify/static registers
  // concrete /index.html and /admin.html routes.
  await registerStaticRoutes(app, context);
  await app.register(fastifyStatic, {
    root: context.publicDir,
    wildcard: false,
    cacheControl: false,
    setHeaders(res, filePath) {
      // HTML must never be served stale: a cached old index.html references
      // asset hashes that no longer exist and Safari saves the text/plain 404
      // as document.txt. Hashed/static assets are immutable.
      if (filePath.endsWith('.html')) {
        res.setHeader('cache-control', 'no-store, no-cache, must-revalidate');
      } else {
        res.setHeader('cache-control', 'public, max-age=31536000, immutable');
      }
    },
  });

  const realtime: ReturnType<typeof createRealtimeBroadcaster> = createRealtimeBroadcaster(context);
  context.notifyTask = realtime.notifyTask;
  const taskInterval: NodeJS.Timeout = realtime.startTaskUpdates();
  const subscriber: Awaited<ReturnType<typeof realtime.startSubscriber>> = await realtime.startSubscriber();
  // The DB reconcile always runs (F5). With Redis it drops to a low-rate safety
  // net — Redis remains the low-latency hint path — so a Redis outage that
  // starts *after* boot degrades to eventual consistency instead of silence,
  // and the account-offline watchdog keeps working either way.
  const realtimeInterval: NodeJS.Timeout = realtime.startPollingFallback(
    subscriber.available ? 10_000 : 2000,
  );
  rootLogger.info(
    { mode: subscriber.available ? 'redis-subscriber+db-reconcile' : 'db-polling' },
    'realtime broadcaster ready',
  );

  await registerApiRoutes(app, context, realtime.broadcast);
  registerRealtimeRoutes(context, realtime);

  app.addHook('onClose', async () => {
    rootLogger.info('viewer shutting down');
    clearInterval(taskInterval);
    clearInterval(evictInterval);
    clearInterval(sessionPruneInterval);
    if (realtimeInterval) clearInterval(realtimeInterval);
    for (const ws of context.websocketClients) ws.close();
    await subscriber.close().catch(() => undefined);
    await semanticSearch.close();
    await authRateLimiter.close();
    await assetCache.close();
    await context.db.close();
  });

  // Drain gracefully on container stop. Without this, SIGTERM kills the process
  // before the onClose hook runs, leaking the pg pool, WS clients, and the
  // Redis subscriber. `app.close()` triggers the onClose hook above.
  let shuttingDown: boolean = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    rootLogger.info({ signal }, 'viewer received shutdown signal');
    try {
      await app.close();
    } catch (err: unknown) {
      rootLogger.warn({ err: err instanceof Error ? err.message : String(err) }, 'viewer shutdown error');
    } finally {
      process.exit(0);
    }
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: '0.0.0.0', port: config.webPort });
  rootLogger.info({ port: config.webPort }, 'viewer listening');
}
