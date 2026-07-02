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
import { refetchMissingFidMeta } from '../viewer/services/weibo/fid-repair.js';
import { registerApiRoutes } from '../viewer/routes/api.js';
import { registerStaticRoutes } from '../viewer/routes/static.js';
import type { ViewerContext } from '../viewer/context.js';
import { createRealtimeBroadcaster } from '../viewer/ws/realtime.js';

export async function startViewer(): Promise<void> {
  const config = loadConfig();
  rootLogger.info({ db: config.databaseUrl, port: config.webPort }, 'viewer starting');

  const app = Fastify({ logger: false, trustProxy: true });
  const db = await ChatDatabase.open(config.databaseUrl);

  rootLogger.info({ redisUrl: config.redisUrl ?? '(db polling fallback)' }, 'initialising asset cache');
  const assetCache = await createAssetCache(db, config.redisUrl, config.redisConnectTimeoutMs);
  rootLogger.info('asset cache ready');

  // Evict stale entries on startup, then daily
  assetCache.evictExpired();
  const evictInterval = setInterval(() => assetCache.evictExpired(), 24 * 60 * 60 * 1000);

  const context: ViewerContext = {
    app,
    config,
    db,
    assetCache,
    publicDir: join(process.cwd(), 'public'),
    websocketClients: new Set(),
  };

  // OpenAPI must be registered before the route modules so every route (legacy
  // /api/* and the new /api/v1/*) is captured from its JSON schema. UI at /api/docs.
  await app.register(fastifySwagger, {
    openapi: {
      info: {
        title: 'Weibo Group Platform API',
        description: 'Query archived Weibo group messages, users, groups, keyword stats and word clouds. '
          + 'The versioned `/api/v1` surface is resource-oriented with response schemas; legacy `/api/*` routes power the built-in UI.',
        version: '1.0.0',
      },
      tags: [
        { name: 'accounts', description: 'Monitored Weibo accounts and their groups' },
        { name: 'messages', description: 'Archived group messages, search and context' },
        { name: 'users', description: 'Group members and scraped user profiles' },
        { name: 'keywords', description: 'Keyword hit statistics' },
        { name: 'analytics', description: 'Word cloud, stats and data export' },
        { name: 'onboarding', description: 'Browser-login account onboarding' },
      ],
    },
  });
  await app.register(fastifySwaggerUi, {
    routePrefix: '/api/docs',
    uiConfig: { docExpansion: 'list', deepLinking: true },
  });

  await app.register(fastifyWebsocket);
  await app.register(fastifyStatic, {
    root: context.publicDir,
    wildcard: false,
  });

  const realtime = createRealtimeBroadcaster(context);
  const subscriber = await realtime.startSubscriber();
  // The DB reconcile always runs (F5). With Redis it drops to a low-rate safety
  // net — Redis remains the low-latency hint path — so a Redis outage that
  // starts *after* boot degrades to eventual consistency instead of silence,
  // and the account-offline watchdog keeps working either way.
  const realtimeInterval = realtime.startPollingFallback(subscriber.available ? 10_000 : 2000);
  rootLogger.info(
    { mode: subscriber.available ? 'redis-subscriber+db-reconcile' : 'db-polling' },
    'realtime broadcaster ready',
  );

  // Background: fetch missing fid metadata without blocking server startup
  setImmediate(() => {
    refetchMissingFidMeta(context).catch((err) => {
      rootLogger.warn({ err: err instanceof Error ? err.message : String(err) }, 'fid-refetch error');
    });
  });

  await registerApiRoutes(app, context, realtime.broadcast);
  app.get('/ws', { websocket: true }, (socket) => {
    realtime.registerConnection(socket);
  });
  await registerStaticRoutes(app, context);

  app.addHook('onClose', async () => {
    rootLogger.info('viewer shutting down');
    clearInterval(evictInterval);
    if (realtimeInterval) clearInterval(realtimeInterval);
    for (const ws of context.websocketClients) ws.close();
    await subscriber.close().catch(() => undefined);
    await assetCache.close();
    await context.db.close();
  });

  // Drain gracefully on container stop. Without this, SIGTERM kills the process
  // before the onClose hook runs, leaking the pg pool, WS clients, and the
  // Redis subscriber. `app.close()` triggers the onClose hook above.
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    rootLogger.info({ signal }, 'viewer received shutdown signal');
    try {
      await app.close();
    } catch (err) {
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
