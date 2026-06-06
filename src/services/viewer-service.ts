import { join } from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db.js';
import { createAssetCache } from '../viewer/services/asset-cache.js';
import { refetchMissingFidMeta } from '../viewer/services/weibo-client.js';
import { registerApiRoutes } from '../viewer/routes/api.js';
import { registerStaticRoutes } from '../viewer/routes/static.js';
import type { ViewerContext } from '../viewer/context.js';
import { createRealtimeBroadcaster } from '../viewer/ws/realtime.js';

export async function startViewer(): Promise<void> {
  const config = loadConfig();
  const app = Fastify({ logger: false });
  const db = new ChatDatabase(config.databasePath);
  const assetCache = await createAssetCache(db, config.redisUrl);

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

  await app.register(fastifyWebsocket);
  await app.register(fastifyStatic, {
    root: context.publicDir,
    wildcard: false,
  });

  const realtime = createRealtimeBroadcaster(context);
  const subscriber = await realtime.startSubscriber();
  const realtimeInterval = subscriber.available ? undefined : realtime.startPollingFallback();

  // Background: fetch missing fid metadata without blocking server startup
  setImmediate(() => {
    refetchMissingFidMeta(context).catch((err) => {
      console.warn('[fid-refetch] error:', err instanceof Error ? err.message : String(err));
    });
  });

  await registerApiRoutes(app, context, realtime.broadcast);
  app.get('/ws', { websocket: true }, (socket) => {
    realtime.registerConnection(socket);
  });
  await registerStaticRoutes(app, context);

  app.addHook('onClose', async () => {
    clearInterval(evictInterval);
    if (realtimeInterval) clearInterval(realtimeInterval);
    for (const ws of context.websocketClients) ws.close();
    await subscriber.close().catch(() => undefined);
    await assetCache.close();
    context.db.close();
  });

  await app.listen({ host: '0.0.0.0', port: config.webPort });
  console.log(`Weibo chat web UI listening on http://localhost:${config.webPort}`);
}
