import { randomUUID } from 'node:crypto';
import { LRUCache } from 'lru-cache';
import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';
import { requirePrincipal } from '../user-auth.js';
import { createApiError, registerContractRoute } from '../contracts/common.js';
import { getUnreadMessagesContract, type UnreadPageQuery } from '../contracts/unread-messages.js';
import { resolveQueryRouteContract, type AccountGroupParams } from '../contracts/v1/routes.js';
import { buildPublicMessageUrl } from '../../utils/message-links.js';

interface Snapshot extends AccountGroupParams {
  owner: string;
  ids: string[];
  total: number;
}

export function registerUnreadMessagesRoute(app: FastifyInstance, context: ViewerContext) {
  // Only IDs are cached. Each page reads currently visible text under the caller's ownership.
  const cache = new LRUCache<string, Snapshot>({
    max: 128,
    maxSize: 200_000,
    sizeCalculation: (snapshot) => snapshot.ids.length,
    ttl: 10 * 60_000,
    updateAgeOnGet: true,
  });
  registerContractRoute<{ Params: AccountGroupParams; Querystring: UnreadPageQuery }>(
    app,
    resolveQueryRouteContract('external', getUnreadMessagesContract),
    {},
    async (request, reply) => {
      const owner: string = requirePrincipal(request).userId;
      const { accountId, groupId }: AccountGroupParams = request.params;
      const { cursor, limit = 10 }: UnreadPageQuery = request.query;
      let snapshot: Snapshot;
      let offset: number = 0;
      let key: string;
      if (cursor) {
        const [token, index]: string[] = cursor.split('.');
        const saved: Snapshot | undefined = cache.get(token);
        offset = Number(index);
        if (
          !saved ||
          saved.owner !== owner ||
          saved.accountId !== accountId ||
          saved.groupId !== groupId ||
          offset >= saved.ids.length
        )
          return reply.code(409).send(createApiError('UNREAD_CURSOR_STALE', 'Restart without a cursor'));
        if (!(await context.db.groups.getGroup(accountId, groupId, owner)))
          return reply.code(404).send(createApiError('GROUP_NOT_FOUND', 'Group not found'));
        snapshot = saved;
        key = token;
      } else {
        const captured: Awaited<ReturnType<typeof context.db.groups.unreadSnapshot>> =
          await context.db.groups.unreadSnapshot(owner, accountId, groupId, 100_000);
        if (!captured) return reply.code(404).send(createApiError('GROUP_NOT_FOUND', 'Group not found'));
        snapshot = { owner, accountId, groupId, ids: captured.ids, total: captured.total };
        key = randomUUID();
      }

      const slice: string[] = snapshot.ids.slice(offset, offset + limit);
      const rows: Awaited<ReturnType<typeof context.db.messages.unreadEvidence>> =
        await context.db.messages.unreadEvidence(owner, accountId, groupId, slice);
      const byId: Map<
        string,
        {
          messageId: string;
          messageTime: number | null;
          senderUid: string | null;
          senderName: string | null;
          messageKind: string;
          recalled: unknown;
          content: string | null;
          contentTruncated: boolean;
        }
      > = new Map(rows.map((row) => [row.messageId, row]));
      const messages: ((typeof rows)[number] & { citationUrl: string })[] = [];
      const missingMessageIds: string[] = [];
      let bytes: number = 0;
      for (const messageId of slice) {
        const row: ReturnType<typeof byId.get> = byId.get(messageId);
        if (row) {
          const item: {
            citationUrl: string;
            messageId: string;
            messageTime: number | null;
            senderUid: string | null;
            senderName: string | null;
            messageKind: string;
            recalled: unknown;
            content: string | null;
            contentTruncated: boolean;
          } = {
            ...row,
            citationUrl: buildPublicMessageUrl(context.config.publicBaseUrl, {
              accountId,
              groupId,
              messageId,
            }),
          };
          const size: number = Buffer.byteLength(JSON.stringify(item));
          if (messages.length && bytes + size > 20_000) break;
          messages.push(item);
          bytes += size;
        } else missingMessageIds.push(messageId);
        offset++;
      }
      const more: boolean = offset < snapshot.ids.length;
      if (more && !cursor) cache.set(key, snapshot);
      return {
        messages,
        missingMessageIds,
        unreadCount: snapshot.total,
        sampled: snapshot.total > snapshot.ids.length,
        throughMessageId: snapshot.ids.at(-1) ?? null,
        nextCursor: more ? `${key}.${offset}` : null,
      };
    },
  );
}
