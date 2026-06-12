import { join } from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { createAssetCache } from '../viewer/services/asset-cache.js';
import { refetchMissingFidMeta } from '../viewer/services/weibo-client.js';
import { registerApiRoutes } from '../viewer/routes/api.js';
import { registerStaticRoutes } from '../viewer/routes/static.js';
import type { ViewerContext } from '../viewer/context.js';
import { createRealtimeBroadcaster } from '../viewer/ws/realtime.js';
import { TelegramCommandService } from './telegram-command-service.js';

export async function startViewer(): Promise<void> {
  const config = loadConfig();
  rootLogger.info({ db: config.databaseUrl, port: config.webPort }, 'viewer starting');

  const app = Fastify({ logger: false }); // request logging handled per-endpoint where useful
  const db = await ChatDatabase.open(config.databaseUrl);

  rootLogger.info({ redisUrl: config.redisUrl ?? '(db polling fallback)' }, 'initialising asset cache');
  const assetCache = await createAssetCache(db, config.redisUrl, config.redisConnectTimeoutMs);
  rootLogger.info('asset cache ready');

  // Evict stale entries on startup, then daily
  assetCache.evictExpired();
  const evictInterval = setInterval(() => assetCache.evictExpired(), 24 * 60 * 60 * 1000);

  rootLogger.info('starting telegram command service');
  const telegramCommands = new TelegramCommandService(
    db,
    rootLogger.child({ component: 'telegram-commands' }),
  );
  await telegramCommands.start();

  const context: ViewerContext = {
    app,
    config,
    db,
    assetCache,
    publicDir: join(process.cwd(), 'public'),
    websocketClients: new Set(),
    telegramCommands,
  };

  await app.register(fastifyWebsocket);
  await app.register(fastifyStatic, {
    root: context.publicDir,
    wildcard: false,
  });

  const realtime = createRealtimeBroadcaster(context);
  const subscriber = await realtime.startSubscriber();
  const realtimeInterval = subscriber.available ? undefined : realtime.startPollingFallback();
  rootLogger.info({ mode: subscriber.available ? 'redis-subscriber' : 'db-polling' }, 'realtime broadcaster ready');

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
    await telegramCommands.stop();
    await subscriber.close().catch(() => undefined);
    await assetCache.close();
    await context.db.close();
  });

  await app.listen({ host: '0.0.0.0', port: config.webPort });
  rootLogger.info({ port: config.webPort }, 'viewer listening');
}
