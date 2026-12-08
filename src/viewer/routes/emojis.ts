import type { FastifyInstance } from 'fastify';
import { requirePrincipal } from '../user-auth.js';
import type { ViewerContext } from '../context.js';
import {
  getWeiboEmojiContract,
  getWeiboEmojiManifestContract,
  type WeiboEmojiParams,
} from '../contracts/emojis.js';
import { registerContractRoute } from '../contracts/common.js';
import { getOrFetchWeiboEmoji, WeiboEmojiAssetError } from '../services/weibo/emoji-assets.js';

export function registerEmojiRoutes(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute(app, getWeiboEmojiManifestContract, {}, async (request) => {
    requirePrincipal(request);
    return { emojis: {}, updatedAt: null, count: 0 };
  });

  registerContractRoute<{ Params: WeiboEmojiParams }>(
    app,
    getWeiboEmojiContract,
    {},
    async (request, reply) => {
      // The user-session hook already protects /api/ui/* routes. Resolve the
      // principal explicitly as a defense-in-depth check and to keep this route
      // consistent with the other authenticated UI handlers.
      requirePrincipal(request);
      try {
        const asset: Awaited<ReturnType<typeof getOrFetchWeiboEmoji>> = await getOrFetchWeiboEmoji(
          context.db.emojis,
          request.params.filename,
        );
        return reply
          .header('cache-control', 'public, max-age=31536000, immutable')
          .type(asset.contentType)
          .send(asset.data);
      } catch (error: unknown) {
        if (error instanceof WeiboEmojiAssetError) {
          return reply.code(error.statusCode).send({ code: error.code, error: error.message });
        }
        throw error;
      }
    },
  );
}
