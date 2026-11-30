import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type { ArchivedPost, PostSelector } from '../../db/repo/post-reads.js';
import { postTarget, resolvePostTarget, type PostRead, type PostTarget } from '../../weibo/post.js';
import { createApiError, registerContractRoute } from '../contracts/common.js';
import { readPostContract } from '../contracts/read-post.js';
import { resolveQueryRouteContract } from '../contracts/v1/routes.js';
import type { ViewerContext } from '../context.js';
import { requirePrincipal } from '../user-auth.js';

export function registerPostRoute(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute<{ Body: PostSelector }>(
    app,
    resolveQueryRouteContract('external', readPostContract),
    { config: { apiTokenScope: 'api:read' } },
    async (req, reply) => {
      const input: PostSelector = req.body,
        owner: string = requirePrincipal(req).userId;
      const direct: PostTarget | undefined = input.url ? postTarget(input.url) : undefined;
      if (
        input.url
          ? !direct || input.groupId || input.messageId || input.assetKey || input.assetType
          : !input.groupId || !input.messageId || !input.assetKey
      )
        return reply
          .code(400)
          .send(
            createApiError(
              'INVALID_POST_SELECTOR',
              'Supply one Weibo status URL or an archived group/message/asset key.',
            ),
          );
      const account: Record<string, unknown> | undefined = await context.db.accounts.getAccount(
        input.accountId,
        owner,
      );
      if (!account) return reply.code(404).send(createApiError('ACCOUNT_NOT_FOUND', 'Account unavailable'));
      let archived: ArchivedPost | undefined;
      try {
        archived = await context.db.postReads.archived(owner, input, direct);
      } catch (error: unknown) {
        if (error instanceof Error && error.message === 'AMBIGUOUS_ASSET')
          return reply
            .code(400)
            .send(createApiError('AMBIGUOUS_ASSET', 'Specify assetType for this asset key'));
        throw error;
      }
      if (!input.refresh && archived?.saved?.complete) return archived.saved;
      const target: PostTarget | undefined = archived?.target ?? direct;
      if (!target)
        return reply.code(404).send(createApiError('POST_NOT_FOUND', 'Owned post attachment unavailable'));
      const incomplete = (
        code: string,
      ):
        | typeof reply
        | (Omit<PostRead, 'post'> & { post: PostRead['post'] | null; summary?: string; url: string }) => {
        if (archived?.saved || archived?.summary)
          return {
            source: 'archive',
            post: archived.saved?.post ?? null,
            archivedAt: archived.archivedAt,
            readAt: new Date().toISOString(),
            url: target.url,
            summary: archived.summary,
            complete: false,
            reason: code,
          };
        const status: 400 | 503 | 502 | 504 =
          code === 'POST_READ_TIMEOUT'
            ? 504
            : code === 'COLLECTOR_UNAVAILABLE'
              ? 503
              : code === 'UNSUPPORTED_POST_URL'
                ? 400
                : 502;
        return reply.code(status).send(createApiError(code, 'The requested live post could not be read'));
      };
      if (!account.enabled || account.archivedAt != null) return incomplete('COLLECTOR_UNAVAILABLE');
      let canonical: typeof target = target;
      if (!canonical.mid) {
        try {
          canonical = await resolvePostTarget(canonical.url, Date.now() + 6000);
        } catch (err: unknown) {
          return incomplete(
            err instanceof Error && err.message === 'UNSUPPORTED_POST_URL'
              ? 'UNSUPPORTED_POST_URL'
              : 'POST_UNAVAILABLE',
          );
        }
        const matched: ArchivedPost | undefined = await context.db.postReads.archived(
          owner,
          { accountId: input.accountId, url: canonical.url },
          canonical,
        );
        if (!input.refresh && matched?.saved?.complete) return matched.saved;
        archived = matched ?? archived;
      }
      const id: string = await context.db.postReads.enqueue(input.accountId, owner, canonical.url);
      const deadline: number = Date.now() + 45_000;
      while (Date.now() < deadline && !reply.raw.destroyed) {
        const job: Awaited<ReturnType<typeof context.db.postReads.result>> =
          await context.db.postReads.result(id, owner);
        if (!job) break;
        if (job.status === 'done') return job.result ?? incomplete(job.error ?? 'POST_UNAVAILABLE');
        await sleep(350);
      }
      return incomplete('POST_READ_TIMEOUT');
    },
  );
}
