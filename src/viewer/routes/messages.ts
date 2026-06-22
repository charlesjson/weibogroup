import type { FastifyInstance } from 'fastify';
import type { RealtimeEvent } from '../../types.js';
import { rootLogger } from '../../logger.js';
import { compactMessages, parseLimit, parseSafeInt } from '../services/common.js';
import { sendGroupTextMessage } from '../services/weibo/client.js';
import type { ViewerContext } from '../context.js';

const accountIdQS = { type: 'string' as const, minLength: 1 };
const groupIdQS = { type: 'string' as const, minLength: 1 };
const MAX_CONTENT_LENGTH = 5000;

export function registerMessageRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (payload: RealtimeEvent | { type: 'ready' }) => void,
): void {
  app.get('/api/messages', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          accountId: { type: 'string' },
          groupId: { type: 'string' },
          senderUid: { type: 'string' },
          q: { type: 'string' },
          limit: { type: 'string', pattern: '^\\d+$' },
          raw: { type: 'string', enum: ['0', '1'] },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, senderUid, q, limit, raw } = (request.query || {}) as Record<string, string | undefined>;
    return {
      messages: compactMessages(await context.db.messages.listMessages({
        accountId: accountId || undefined,
        groupId: groupId || undefined,
        senderUid: senderUid || undefined,
        search: q || undefined,
        limit: parseLimit(limit),
      }), raw === '1'),
    };
  });

  app.get('/api/messages/window', {
    schema: {
      querystring: {
        type: 'object', required: ['accountId', 'groupId'],
        properties: {
          accountId: accountIdQS, groupId: groupIdQS,
          limit: { type: 'string', pattern: '^\\d+$' },
          beforeMessageId: { type: 'string' }, afterMessageId: { type: 'string' },
          senderUid: { type: 'string' },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, limit, beforeMessageId, afterMessageId, senderUid } = (request.query || {}) as Record<string, string | undefined>;
    return {
      messages: compactMessages(await context.db.messages.messageWindow({
        accountId: accountId!, groupId: groupId!,
        limit: parseLimit(limit, 80, 200),
        beforeMessageId: beforeMessageId || undefined,
        afterMessageId: afterMessageId || undefined,
        senderUid: senderUid || undefined,
      })),
    };
  });

  app.get('/api/messages/search', {
    schema: {
      querystring: {
        type: 'object', required: ['q'],
        properties: {
          accountId: { type: 'string' }, groupId: { type: 'string' },
          senderUid: { type: 'string' },
          q: { type: 'string', minLength: 1 },
          limit: { type: 'string', pattern: '^\\d+$' },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, senderUid, q, limit } = (request.query || {}) as Record<string, string | undefined>;
    return {
      messages: (await context.db.messages.listMessages({
        accountId: accountId || undefined, groupId: groupId || undefined,
        senderUid: senderUid || undefined,
        search: q || undefined,
        limit: parseLimit(limit, 100, 1000),
      })).reverse().map((message) => ({
        accountId: message.accountId, groupId: message.groupId,
        groupName: message.groupName, messageId: message.messageId,
        messageTime: message.messageTime, senderUid: message.senderUid,
        senderName: message.senderName, content: message.content,
        mediaType: message.mediaType,
      })),
    };
  });

  app.get('/api/messages/context', {
    schema: {
      querystring: {
        type: 'object', required: ['accountId', 'groupId', 'messageId'],
        properties: {
          accountId: accountIdQS, groupId: groupIdQS,
          messageId: { type: 'string', minLength: 1 },
          before: { type: 'string', pattern: '^\\d+$' },
          after: { type: 'string', pattern: '^\\d+$' },
          raw: { type: 'string', enum: ['0', '1'] },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, messageId, before, after, raw } = (request.query || {}) as Record<string, string | undefined>;
    return {
      messages: compactMessages(await context.db.messages.messageContext({
        accountId: accountId!, groupId: groupId!, messageId: messageId!,
        before: parseSafeInt(before, 30), after: parseSafeInt(after, 30),
      }), raw === '1'),
      targetMessageId: messageId,
    };
  });

  app.get('/api/messages/jump', {
    schema: {
      querystring: {
        type: 'object', required: ['accountId', 'groupId', 'fromTs', 'toTs'],
        properties: {
          accountId: accountIdQS, groupId: groupIdQS,
          fromTs: { type: 'string', pattern: '^\\d+$' },
          toTs: { type: 'string', pattern: '^\\d+$' },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, fromTs, toTs } = (request.query || {}) as Record<string, string>;
    const from = Number(fromTs), to = Number(toTs);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) {
      return { messageId: null };
    }
    const messageId = await context.db.messages.findFirstMessageInRange(accountId, groupId, from, to);
    return { messageId: messageId ?? null };
  });

  app.post('/api/messages/send', {
    schema: {
      body: {
        type: 'object', required: ['accountId', 'groupId', 'content'],
        properties: {
          accountId: { type: 'string', minLength: 1 },
          groupId: { type: 'string', minLength: 1 },
          content: { type: 'string', minLength: 1, maxLength: MAX_CONTENT_LENGTH },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, content } = request.body as Record<string, string>;
    rootLogger.info({ accountId, groupId, len: content.length }, 'message send');
    const event = await sendGroupTextMessage(context, accountId, groupId, content);
    broadcast(event);
    return { ok: true, event };
  });
}
