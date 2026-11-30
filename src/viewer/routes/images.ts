import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';
import { registerContractRoute } from '../contracts/common.js';
import { resolveQueryRouteContract } from '../contracts/v1/routes.js';
import { getMessageImageContract, type MessageImageKey } from '../contracts/images.js';
import { readMessageImage, AssetProxyError } from '../services/message-images.js';
import { requirePrincipal } from '../user-auth.js';

export function registerImageReadRoutes(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute<{ Querystring: MessageImageKey }>(
    app,
    resolveQueryRouteContract('external', getMessageImageContract),
    {},
    async (request, reply) => {
      const controller: AbortController = new AbortController();
      const abort = (): void => {
        if (!reply.raw.writableFinished) controller.abort(new Error('Image request canceled'));
      };
      request.raw.once('aborted', abort);
      reply.raw.once('close', abort);
      try {
        const image: Awaited<ReturnType<typeof readMessageImage>> = await readMessageImage(
          context,
          requirePrincipal(request).userId,
          request.query,
          controller.signal,
        );
        return reply
          .header('content-type', image.mediaType)
          .header('content-length', image.data.byteLength)
          .header('cache-control', 'private, no-store')
          .header('x-content-type-options', 'nosniff')
          .header('x-weibogroup-image-binding', image.binding)
          .header('x-weibogroup-image-sha256', image.digest)
          .header('x-weibogroup-image-count', image.imageCount)
          .header('x-weibogroup-image-preview', image.preview ? '1' : '0')
          .send(image.data);
      } catch (error: unknown) {
        if (error instanceof AssetProxyError)
          return reply
            .code(error.statusCode)
            .send({ code: error.code, error: 'Archived image source could not be read' });
        throw error;
      } finally {
        request.raw.removeListener('aborted', abort);
        reply.raw.removeListener('close', abort);
      }
    },
  );
}
