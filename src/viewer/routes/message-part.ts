import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';
import { createApiError, registerContractRoute } from '../contracts/common.js';
import { messagePartContract, type MessagePartRequest } from '../contracts/message-part.js';
import { messageSchema } from '../contracts/v1/resources.js';
import { resolveQueryRouteContract } from '../contracts/v1/routes.js';
import { compactMessages } from '../services/common.js';
import { requirePrincipal } from '../user-auth.js';

export function registerMessagePartRoute(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute<{ Querystring: MessagePartRequest }>(
    app,
    resolveQueryRouteContract('external', messagePartContract),
    { config: { apiTokenScope: 'api:read' } },
    async (request, reply) => {
      const {
        accountId,
        groupId,
        messageId,
        field = 'content',
        raw = false,
        partBytes = 65536,
        expectedContentHash,
        cursor,
      } = request.query;
      const messageKey = { accountId, groupId, messageId };
      const owner = requirePrincipal(request).userId;
      const rows = await context.db.messages.getMessagesByKeys([messageKey], owner);
      reply.header('cache-control', 'private, no-store');
      if (!rows.length)
        return reply.code(404).send(createApiError('MESSAGE_NOT_FOUND', 'Message unavailable'));
      const content = typeof rows[0].content === 'string' ? rows[0].content : '';
      const stale = () =>
        reply.code(409).send(createApiError('MESSAGE_PART_STALE', 'Restart from the first part'));
      if (
        expectedContentHash &&
        createHash('sha256').update(content).digest('hex').slice(0, 16) !== expectedContentHash
      )
        return stale();
      // Serialize exactly the public batch representation, including its field allowlist.
      const text =
        field === 'content'
          ? content
          : reply.compileSerializationSchema(messageSchema)(compactMessages(rows, raw)[0]);
      const bytes = Buffer.from(text, 'utf8');
      const version = createHash('sha256')
        .update(JSON.stringify([owner, accountId, groupId, messageId, field, raw]))
        .update(bytes)
        .digest('hex')
        .slice(0, 24);
      const [expectedVersion, offset] = cursor?.split('_') ?? [];
      const startByte = cursor ? Number(offset) : 0;
      const continuationByte = (at: number) => (bytes[at] & 0xc0) === 0x80;
      if (cursor && (expectedVersion !== version || startByte >= bytes.length || continuationByte(startByte)))
        return stale();
      let endByte = Math.min(bytes.length, startByte + Math.min(partBytes, 1024 * 1024));
      while (endByte < bytes.length && continuationByte(endByte)) endByte--;
      return {
        messageKey,
        field,
        startByte,
        endByte,
        totalBytes: bytes.length,
        text: bytes.toString('utf8', startByte, endByte),
        nextCursor: endByte < bytes.length ? version + '_' + endByte : null,
      };
    },
  );
}
