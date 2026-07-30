import type { FastifyInstance } from 'fastify';
import { AssetProxyError, proxyAsset } from '../services/weibo/asset-proxy.js';
import type { ViewerContext } from '../context.js';
import { requirePrincipal } from '../user-auth.js';

export function registerAssetRoutes(app: FastifyInstance, context: ViewerContext): void {
  app.get<{ Querystring: { accountId: string; url: string; filename?: string } }>('/api/ui/assets/proxy', {
    schema: {
      querystring: {
        type: 'object', additionalProperties: false, required: ['accountId', 'url'],
        properties: {
          accountId: { type: 'string', minLength: 1 },
          url: { type: 'string', minLength: 1 },
          filename: { type: 'string', minLength: 1 },
        },
      },
    },
  }, async (request, reply) => {
    const { accountId, url, filename } = request.query;
    try {
      const proxied = await proxyAsset(context, accountId, url, requirePrincipal(request).userId);
      for (const [name, value] of Object.entries(proxied.headers)) reply.header(name, value);
      if (filename) {
        const safe = filename.replace(/[^\w一-鿿　-〿＀-￯.\-_ ()[\]]/g, '_');
        reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safe)}`);
      }
      return reply.code(proxied.status).send(proxied.body);
    } catch (error) {
      if (error instanceof AssetProxyError) {
        return reply.code(error.statusCode).send({ code: error.code, error: error.message });
      }
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(500).send({ code: 'ASSET_PROXY_FAILED', error: message });
    }
  });
}
