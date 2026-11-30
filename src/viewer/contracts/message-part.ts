import { apiErrorSchema, defineAiRouteContract, type RouteContract } from './common.js';
import { messageResourceKeySchema } from './v1/resources.js';
import type { MessageResourceKey } from '../../db/repo/messages.js';

export interface MessagePartRequest extends MessageResourceKey {
  field?: 'content' | 'messageJson';
  raw?: boolean;
  partBytes?: number;
  cursor?: string;
  expectedContentHash?: string;
}

const cursorSchema = {
  type: 'string',
  pattern: '^[a-f0-9]{24}_[1-9][0-9]{0,9}$',
} as const;
const fieldSchema = {
  type: 'string',
  enum: ['content', 'messageJson'],
} as const;

export const messagePartContract = defineAiRouteContract('getArchivedMessagePart', {
  method: 'GET',
  path: '/messages/part',
  schema: {
    tags: ['messages'],
    summary: 'Read a UTF-8 part of one owned archived message',
    description:
      'Returns at most 1 MiB per call. Pass nextCursor to continue the same version, field and raw mode. A changed message requires restarting the read.',
    'x-mcp-enabled': false,
    'x-mcp-read-only': true,
    querystring: {
      ...messageResourceKeySchema,
      properties: {
        accountId: {
          type: 'string',
          description: 'Account ID from the message key.',
        },
        groupId: {
          type: 'string',
          description: 'Group ID from the same message key.',
        },
        messageId: {
          type: 'string',
          description: 'Message ID from the same message key.',
        },
        field: {
          ...fieldSchema,
          description: 'Select the message text or the public JSON record.',
        },
        raw: {
          type: 'boolean',
          description: 'Include raw archive fields in the JSON representation.',
        },
        partBytes: {
          type: 'integer',
          minimum: 4,
          maximum: 2147483647,
          default: 65536,
          description: 'Preferred UTF-8 bytes per part; at most 1 MiB is returned.',
        },
        cursor: {
          ...cursorSchema,
          description: 'Copy nextCursor from the previous part. Omit on the first call.',
        },
        expectedContentHash: {
          type: 'string',
          pattern: '^[a-f0-9]{16}$',
          description: 'Optional first 16 hex digits of the expected SHA-256 of message content.',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['messageKey', 'field', 'startByte', 'endByte', 'totalBytes', 'text', 'nextCursor'],
        properties: {
          messageKey: messageResourceKeySchema,
          field: fieldSchema,
          text: { type: 'string' },
          startByte: { type: 'integer' },
          endByte: { type: 'integer' },
          totalBytes: { type: 'integer' },
          nextCursor: { anyOf: [cursorSchema, { type: 'null' }] },
        },
      },
      404: apiErrorSchema,
      409: apiErrorSchema,
    },
  },
  examples: {
    errors: {
      404: {
        description: 'The message is unavailable to the caller.',
        example: { code: 'MESSAGE_NOT_FOUND', error: 'Message unavailable' },
      },
      409: {
        description: 'The content version or cursor no longer matches.',
        example: { code: 'MESSAGE_PART_STALE', error: 'Restart from the first part' },
      },
    },
    parameters: {
      accountId: 'a',
      groupId: 'g',
      messageId: 'm',
      field: 'content',
      raw: false,
      partBytes: 65536,
      cursor: '0123456789abcdef01234567_65536',
      expectedContentHash: '0123456789abcdef',
    },
    success: {
      messageKey: { accountId: 'a', groupId: 'g', messageId: 'm' },
      field: 'content',
      startByte: 0,
      endByte: 5,
      totalBytes: 5,
      text: 'hello',
      nextCursor: null,
    },
  },
}) satisfies RouteContract;
