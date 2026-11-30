import {
  defineAiRouteContract,
  apiErrorSchema,
  nullableStringSchema,
  nullableIntegerSchema,
  type RouteContract,
} from './common.js';

const cursor = {
  type: 'string',
  pattern: '^[a-f0-9-]{36}\\.[1-9][0-9]{0,5}$',
  description: 'Opaque nextCursor from the same group. Omit on the first request.',
} as const;
const fixture = '84a92298-4524-4c65-ab85-1cf44fe42ea0.10' satisfies string;
const row = {
  messageId: { type: 'string' },
  messageTime: nullableIntegerSchema,
  senderUid: nullableStringSchema,
  senderName: nullableStringSchema,
  messageKind: { type: 'string' },
  content: nullableStringSchema,
  recalled: { type: 'boolean' },
  contentTruncated: { type: 'boolean' },
  citationUrl: { type: 'string' },
} as const;

export interface UnreadPageQuery {
  cursor?: string;
  limit?: number;
}

export const getUnreadMessagesContract = defineAiRouteContract('getUnreadMessages', {
  method: 'GET',
  path: '/accounts/:accountId/groups/:groupId/unread-messages',
  schema: {
    tags: ['messages'],
    summary: 'Read unread messages for the calling agent to summarize',
    description:
      'Read a chronological page from the caller’s unread snapshot without advancing their read position. Summarize the returned messages in the current conversation. Follow nextCursor until null. Check sampled, missingMessageIds and contentTruncated before claiming complete coverage. Retrieve longer text or attachment details by message key. An expired cursor requires restarting the read.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: {
        accountId: {
          type: 'string',
          minLength: 1,
          maxLength: 512,
          description: 'Owned account ID from listGroups.',
        },
        groupId: {
          type: 'string',
          minLength: 1,
          maxLength: 512,
          description: 'Group ID from the same listGroups row.',
        },
      },
    },
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cursor,
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          default: 10,
          description: 'Number of snapshot messages per page, up to 20.',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: [
          'messages',
          'unreadCount',
          'sampled',
          'throughMessageId',
          'nextCursor',
          'missingMessageIds',
        ],
        properties: {
          messages: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: Object.keys(row),
              properties: row,
            },
          },
          unreadCount: { type: 'integer' },
          sampled: {
            type: 'boolean',
            description:
              'More than 100,000 unread messages. The snapshot contains the first and last 50,000.',
          },
          throughMessageId: nullableStringSchema,
          nextCursor: nullableStringSchema,
          missingMessageIds: { type: 'array', items: { type: 'string' } },
        },
      },
      404: apiErrorSchema,
      409: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id', groupId: 'group-id', cursor: fixture, limit: 10 },
    success: {
      messages: [
        {
          messageId: '101',
          messageTime: 1780000000,
          senderUid: '42',
          senderName: 'Example',
          messageKind: 'text',
          content: 'See you at three.',
          recalled: false,
          contentTruncated: false,
          citationUrl: 'https://chat.example/?accountId=account-id&groupId=group-id&messageId=101',
        },
      ],
      unreadCount: 1,
      sampled: false,
      throughMessageId: '101',
      nextCursor: null,
      missingMessageIds: [],
    },
    errors: {
      404: {
        description: 'Group unavailable to the caller.',
        example: { code: 'GROUP_NOT_FOUND', error: 'Group not found' },
      },
      409: {
        description: 'The unread snapshot expired or belongs to another scope.',
        example: { code: 'UNREAD_CURSOR_STALE', error: 'Restart without a cursor' },
      },
    },
  },
}) satisfies RouteContract;
