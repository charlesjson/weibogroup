import type { FastifyInstance } from 'fastify';
import { AssetProxyError, proxyAsset } from '../services/weibo/asset-proxy.js';
import type { ViewerContext } from '../context.js';
import { requirePrincipal } from '../user-auth.js';
import {
  proxyAssetContract,
  resolveVideoContract,
  type AssetProxyQuery,
  type VideoResolveQuery,
} from '../contracts/assets.js';
import { resolveWeiboVideo } from '../services/weibo/video-resolver.js';
import { registerContractRoute } from '../contracts/common.js';

export function registerAssetRoutes(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute<{ Querystring: VideoResolveQuery }>(
    app,
    resolveVideoContract,
    {},
    async (request, reply) => {
      reply.header('cache-control', 'no-store');
      try {
        return await resolveWeiboVideo(
          context,
          request.query.accountId,
          request.query.url,
          requirePrincipal(request).userId,
        );
      } catch (error: unknown) {
        if (error instanceof AssetProxyError)
          return reply.code(error.statusCode).send({ code: error.code, error: error.message });
        return reply.code(502).send({ code: 'VIDEO_UNAVAILABLE', error: 'Video is unavailable' });
      }
    },
  );
  registerContractRoute<{ Querystring: AssetProxyQuery }>(
    app,
    proxyAssetContract,
    {},
    async (request, reply) => {
      const { accountId, url, filename, transcode, avatar, refresh }: AssetProxyQuery = request.query;
      try {
        const rangeHeader = request.headers.range as string | undefined;
        const proxied: Awaited<ReturnType<typeof proxyAsset>> = await proxyAsset(context, accountId, url, {
          ownerUserId: requirePrincipal(request).userId,
          rangeHeader,
          transcode,
          sourceFilename: filename,
          permanentCache: avatar === 1,
          refresh: refresh !== undefined,
        });
        for (const [name, value] of Object.entries(proxied.headers)) reply.header(name, value);
        if (filename && !transcode) {
          const safe: string = filename.replace(/[^\w一-鿿　-〿＀-￯.\-_ ()[\]]/g, '_');
          reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safe)}`);
        }
        return reply.code(proxied.status).send(proxied.body);
      } catch (error: unknown) {
        if (error instanceof AssetProxyError) {
          return reply.code(error.statusCode).send({ code: error.code, error: error.message });
        }
        const message: string = error instanceof Error ? error.message : String(error);
        return reply.code(500).send({ code: 'ASSET_PROXY_FAILED', error: message });
      }
    },
  );
}
