import type { FastifyInstance } from 'fastify';
import { proxyAsset } from '../services/weibo/asset-proxy.js';
import type { ViewerContext } from '../context.js';

export function registerAssetRoutes(app: FastifyInstance, context: ViewerContext): void {
  app.get('/api/assets/proxy', {
    schema: {
      querystring: {
        type: 'object', required: ['accountId', 'url'],
        properties: {
          accountId: { type: 'string', minLength: 1 },
          url: { type: 'string', minLength: 1 },
          filename: { type: 'string' },
        },
      },
    },
  }, async (request, reply) => {
    const { accountId, url, filename } = (request.query || {}) as Record<string, string | undefined>;
    try {
      const proxied = await proxyAsset(context, accountId!, url!);
      for (const [name, value] of Object.entries(proxied.headers)) reply.header(name, value);
      if (filename) {
        const safe = filename.replace(/[^\w一-鿿　-〿＀-￯.\-_ ()[\]]/g, '_');
        reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safe)}`);
      }
      return reply.code(proxied.status).send(proxied.body);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = /not found/i.test(message) ? 404 : /required|allowed|cookies/i.test(message) ? 400 : 500;
      return reply.code(status).send({ error: message });
    }
  });
}
