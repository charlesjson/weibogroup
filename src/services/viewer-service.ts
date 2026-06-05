import { join } from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db.js';
import { registerApiRoutes } from '../viewer/routes/api.js';
import { registerStaticRoutes } from '../viewer/routes/static.js';
import type { ViewerContext } from '../viewer/context.js';
import { createRealtimeBroadcaster } from '../viewer/ws/realtime.js';

export async function startViewer(): Promise<void> {
  const config = loadConfig();
  const app = Fastify({ logger: false });
  const context: ViewerContext = {
    app,
    config,
    db: new ChatDatabase(config.databasePath),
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

  await registerApiRoutes(app, context, realtime.broadcast);
  app.get('/ws', { websocket: true }, (socket) => {
    realtime.registerConnection(socket);
  });
  await registerStaticRoutes(app, context);

  app.addHook('onClose', async () => {
    if (realtimeInterval) clearInterval(realtimeInterval);
    for (const ws of context.websocketClients) ws.close();
    await subscriber.close().catch(() => undefined);
    context.db.close();
  });

  await app.listen({ host: '0.0.0.0', port: config.webPort });
  console.log(`Weibo chat web UI listening on http://localhost:${config.webPort}`);
}
