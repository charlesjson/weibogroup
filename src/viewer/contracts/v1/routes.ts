import { getUnreadMessagesContract } from '../unread-messages.js';
import { readStateFields } from './resources.js';
import { messagePartContract } from '../message-part.js';
import { readPostContract } from '../read-post.js';
import { imageAiContracts } from '../images.js';
import { collectionAiContracts } from '../collection.js';
import { notificationDiagnosticContracts } from '../notification-diagnostics.js';
import type { MessageSearchMode } from '../../../db/types.js';
import type { AssetResourceKey, MessageResourceKey } from '../../../db/repo/messages.js';
import {
  MAX_MESSAGE_CONTENT_LENGTH,
  type ApiGroup,
  type ApiMessage,
  type ApiUserProfile,
} from '../../../types.js';
import {
  apiErrorSchema,
  defineAiRouteContract,
  defineRouteContract,
  emptyObjectSchema,
  openObjectSchema,
  PG_INTEGER_MAX,
  type RouteContract,
} from '../common.js';
import {
  accountSchema,
  assetResourceKeySchema,
  assetSchema,
  arrayEnvelopeSchema,
  groupSchema,
  messagePageSchema,
  messageResourceKeySchema,
  messageSchema,
  timeBucketSchema,
  userMessageStatSchema,
  userProfileSchema,
} from './resources.js';
import { monitorAiContracts } from '../monitor.js';
import { exportAiContracts } from '../exports.js';

export type Period = 'daily' | 'weekly' | 'monthly';
export type QueryRouteBoundary = 'external' | 'browser';

export const QUERY_ROUTE_PREFIXES = {
  external: '/api/v1',
  browser: '/api/ui',
} as const;

export function resolveQueryRouteContract<const T extends RouteContract>(
  boundary: QueryRouteBoundary,
  contract: T,
): Omit<T, 'path'> & { readonly path: string } {
  return { ...contract, path: `${QUERY_ROUTE_PREFIXES[boundary]}${contract.path}` };
}

export interface MessageListQuery {
  accountId?: string;
  groupId?: string;
  senderUid?: string;
  q?: string;
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string;
  order?: 'asc' | 'desc';
  sort?: 'time' | 'relevance';
  searchMode?: MessageSearchMode;
  raw?: '0' | '1';
  includeSearchMetadata?: boolean;
}

export interface AccountParams {
  accountId: string;
}
export interface DirectMessageContactsQuery {
  count?: number;
  refresh?: '0' | '1';
  q?: string;
}
export interface DirectMessageThreadParams extends AccountParams {
  uid: string;
}
export interface DirectMessageThreadQuery {
  maxId?: string;
  count?: number;
  refresh?: '0' | '1';
  backfill?: '0' | '1';
  q?: string;
}
export interface AccountGroupParams {
  accountId: string;
  groupId: string;
}
export interface UserParams {
  uid: string;
}
export interface SendGroupMessageBody {
  content: string;
}
export interface SendGroupImageBody {
  image: string;
  fileName: string;
}
export interface RecallGroupMessageParams extends AccountGroupParams {
  messageId: string;
}
export interface SendGroupAttitudeBody {
  attitude: string;
  type?: 1 | 2;
}
export interface SendDirectMessageBody {
  uid: string;
  content: string;
}
export interface SendDirectMessageImageBody {
  uid: string;
  image: string;
  fileName: string;
}
export interface PaginationQuery {
  limit?: number;
  offset?: number;
}
export interface CursorPaginationQuery {
  limit?: number;
  cursor?: string;
}
export interface GroupListRequestQuery extends CursorPaginationQuery {
  accountId?: string;
  q?: string;
}
export interface UserListQuery extends PaginationQuery {
  accountId?: string;
  groupId?: string;
  q?: string;
}
export interface MemberListQuery extends PaginationQuery {
  q?: string;
}
export interface MessageContextQuery extends AccountGroupParams {
  messageId: string;
  before?: number;
  after?: number;
  raw?: '0' | '1';
}
export interface MarkGroupReadBody {
  messageId: string;
}
export interface MessageWindowQuery extends AccountGroupParams {
  limit?: number;
  beforeMessageId?: string;
  afterMessageId?: string;
  afterMessageTime?: number;
  senderUid?: string;
}
export interface MessageJumpQuery extends AccountGroupParams {
  from: string;
  to: string;
}
export interface MessageTimelineQuery {
  period?: Period;
  accountId?: string;
  groupId?: string;
  senderUid?: string;
  q?: string;
  from?: string;
  to?: string;
}
export interface UserMessageStatsQuery extends PaginationQuery {
  accountId: string;
  groupId?: string;
  from?: string;
  to?: string;
}
export interface KeywordStatsQuery {
  keyword: string;
  period?: Period;
  accountId?: string;
  groupId?: string;
  from?: string;
  to?: string;
}
export interface MessageBatchBody {
  keys: MessageResourceKey[];
  raw?: boolean;
}
export interface UserBatchBody {
  uids: string[];
}
export interface AssetBatchBody {
  keys: AssetResourceKey[];
}
export interface AccountMessageParams extends AccountParams {
  messageId: string;
}
export interface BilateralFriendsQuery {
  q?: string;
}
export interface LookupWeiboUserQuery {
  uid?: string;
  screenName?: string;
}
export interface ConversationPinBody {
  targetType: 'dm' | 'group';
  targetId: string;
  pinned: boolean;
}
export interface GroupNotificationSettingBody {
  muted: boolean;
}
export interface DirectMessageBlockStatusQuery {
  uids?: string;
  includePublic?: '0' | '1';
}
export interface DirectMessageBlockBody {
  uids: string[];
  blocked: boolean;
}
export interface PublicDirectMessageBlockBody {
  blocked: boolean;
}
export interface FetchLiveMessagesBody {
  messageIds: string[];
}
export interface ShortUrlInfoQuery {
  url: string;
}

export const NO_CONTROL_CHARACTERS_PATTERN = '^[^\\u0000-\\u001F\\u007F]*$' satisfies string;
export const SAFE_IDENTIFIER_PATTERN =
  '^(?!\\.{1,2}$)(?=[^\\u0000-\\u001F\\u007F]*\\S)[^\\u0000-\\u001F\\u007F]+$' satisfies string;

const nameLookupSchema = {
  type: 'string',
  minLength: 1,
  maxLength: 100,
  pattern: '^(?=[^\\u0000-\\u001F\\u007F]*\\S)[^\\u0000-\\u001F\\u007F]+$',
  description:
    'Literal case-insensitive nickname or UID substring. Percent and underscore are literal characters, not wildcards.',
} as const;

export const nonBlankIdentifierSchema = {
  type: 'string',
  minLength: 1,
  maxLength: 512,
  pattern: SAFE_IDENTIFIER_PATTERN,
} as const;
export const accountIdSchema = {
  ...nonBlankIdentifierSchema,
  description: 'Account identifier returned by listAccounts.',
} as const;
export const groupIdSchema = {
  ...nonBlankIdentifierSchema,
  description: 'Account-scoped group identifier returned by listGroups; always pair it with accountId.',
} as const;
export const userIdSchema = {
  ...nonBlankIdentifierSchema,
  description: 'Weibo user identifier returned in message senderUid or a user/member response.',
} as const;
export const messageIdSchema = {
  ...nonBlankIdentifierSchema,
  description: 'Message identifier returned by searchMessages or another message operation.',
} as const;
export const fromDaySchema = {
  type: 'string',
  pattern: '^\\d{4}-\\d{2}-\\d{2}$',
  description: 'Inclusive valid calendar day in the configured application timezone (YYYY-MM-DD).',
} as const;
export const toDaySchema = {
  ...fromDaySchema,
  description:
    'Inclusive valid calendar day in the configured application timezone (YYYY-MM-DD); must not precede from.',
} as const;
export const periodSchema = {
  type: 'string',
  enum: ['daily', 'weekly', 'monthly'],
  default: 'daily',
  description: 'Calendar bucket size in the configured application timezone.',
} as const;
export const offsetSchema = {
  type: 'integer',
  minimum: 0,
  maximum: PG_INTEGER_MAX,
  default: 0,
  description: 'Zero-based result offset; advance by the number of returned rows.',
} as const;

const opaqueCursorSchema = {
  type: 'string',
  minLength: 1,
  maxLength: 4096,
  pattern: '^[A-Za-z0-9_-]+$',
} as const;
const accountCursorSchema = {
  ...opaqueCursorSchema,
  description:
    'Opaque nextCursor returned by listAccounts; pass it back only to listAccounts. Omit it on the first page; null in the response means pagination is complete.',
} as const;
const groupCursorSchema = {
  ...opaqueCursorSchema,
  description:
    'Opaque nextCursor returned by listGroups; pass it back only to listGroups with the same accountId and q filters. Omit it on the first page; null means pagination is complete.',
} as const;
const messageCursorSchema = {
  ...opaqueCursorSchema,
  description:
    'Opaque nextCursor returned by searchMessages; pass it back only to searchMessages with identical filters, searchMode, sort, and order. Omit it on the first page; null means pagination is complete.',
} as const;

export const messageQueryProperties = {
  includeSearchMetadata: {
    type: 'boolean',
    default: true,
    description:
      'Set false for bulk reads to omit per-message search scores, snippets and highlights and skip their computation. Matching, sorting, nextCursor, and top-level search/pagination metadata are unchanged. May change between cursor pages.',
  },
  accountId: accountIdSchema,
  groupId: groupIdSchema,
  senderUid: userIdSchema,
  q: {
    type: 'string',
    minLength: 1,
    maxLength: 500,
    pattern: NO_CONTROL_CHARACTERS_PATTERN,
    description:
      'Non-blank expression search over content and sender. Supports quoted phrases with \\\" escapes, AND/OR/NOT (or &&/||/!), parentheses, implicit AND, from:<sender> (for example from:user && "keyword"), and msgtype:<img|video|file|audio|link|emoticon|hongbao|weibo_status|system|recall|text>. Unknown msgtype values are invalid. NOT has highest precedence, then AND, then OR.',
  },
  from: fromDaySchema,
  to: toDaySchema,
  limit: {
    type: 'integer',
    minimum: 1,
    maximum: 1000,
    default: 100,
    description: 'Maximum messages in this page.',
  },
  cursor: messageCursorSchema,
  order: {
    type: 'string',
    enum: ['asc', 'desc'],
    default: 'desc',
    description: 'Message order; desc returns newest first. sort=relevance requires order=desc.',
  },
  sort: {
    type: 'string',
    enum: ['time', 'relevance'],
    default: 'time',
    description:
      'time preserves chronological order; relevance requires q and ranks matches using searchMode.',
  },
  searchMode: {
    type: 'string',
    enum: ['lexical', 'semantic', 'hybrid'],
    default: 'lexical',
    description:
      'Relevance engine. semantic/hybrid require q with sort=relevance; first-page provider/index failures return an explicit lexical fallback.',
  },
  raw: {
    type: 'string',
    enum: ['0', '1'],
    default: '0',
    description:
      'String flag, not a boolean: use "0" by default or "1" to include rawJson. raw=1 can substantially increase response size.',
  },
} as const;

const DEFAULT_MESSAGE_CURSOR_EXAMPLE: string = Buffer.from(
  JSON.stringify({
    version: 2,
    position: {
      messageTime: 1_783_166_400,
      messageId: '5000123456789012',
      accountId: 'account-id',
      groupId: 'group-id',
    },
    filterKey: JSON.stringify([
      'account-id',
      'group-id',
      '1234567890',
      'incident report',
      '2026-07-01',
      '2026-07-07',
      'desc',
    ]),
  }),
  'utf8',
).toString('base64url');
const DEFAULT_ACCOUNT_CURSOR_EXAMPLE: string = Buffer.from(
  JSON.stringify({
    version: 1,
    resource: 'accounts',
    filterKey: 'all',
    position: { displayOrder: 0, accountId: 'account-id' },
  }),
  'utf8',
).toString('base64url');
const DEFAULT_GROUP_CURSOR_EXAMPLE: string = Buffer.from(
  JSON.stringify({
    version: 1,
    resource: 'groups',
    filterKey: JSON.stringify(['account-id', 'example']),
    position: {
      accountId: 'account-id',
      groupId: 'group-id',
      name: 'Example group',
      displayOrder: 0,
    },
  }),
  'utf8',
).toString('base64url');

const exampleValues = {
  accountId: 'account-id',
  groupId: 'group-id',
  uid: '1234567890',
  senderUid: '1234567890',
  messageId: '5000123456789012',
  beforeMessageId: '5000123456789012',
  afterMessageId: '5000123456789013',
  afterMessageTime: 1700000000,
  q: 'incident report',
  keyword: '故障',
  from: '2026-07-01',
  to: '2026-07-07',
  limit: 100,
  offset: 0,
  cursor: DEFAULT_MESSAGE_CURSOR_EXAMPLE,
  order: 'desc',
  sort: 'time',
  searchMode: 'lexical',
  includeSearchMetadata: false,
  raw: '0',
  period: 'daily',
  before: 30,
  after: 30,
} as const;

type ExampleName = keyof typeof exampleValues;
function parameterExamples(...names: ExampleName[]): Record<string, string | number | boolean> {
  return Object.fromEntries(names.map((name) => [name, exampleValues[name]]));
}

const accountExample: {
  accountId: string;
  label: string;
  uid: string;
  screenName: string;
  avatarUrl: null;
  enabled: boolean;
  archivedAt: null;
  displayOrder: number;
  groupCount: number;
  messageCount: number;
} = {
  accountId: 'account-id',
  label: 'Research account',
  uid: '1234567890',
  screenName: 'Example account',
  avatarUrl: null,
  enabled: true,
  archivedAt: null,
  displayOrder: 0,
  groupCount: 1,
  messageCount: 42,
};
const groupExample = {
  accountId: 'account-id',
  groupId: 'group-id',
  name: 'Example group',
  tracked: true,
  displayOrder: 0,
  messageCount: 42,
  firstMessageTime: 1_751_328_000,
  lastMessageTime: 1_751_846_400,
  newestMid: '5000123456789012',
  oldestMid: '5000123456789000',
  lastPollAt: 1_751_846_400,
  gapFilledAt: 1_751_846_400,
  active: true,
  openGapCount: 0,
  hasOpenGap: false,
} satisfies Partial<ApiGroup>;
const userExample = {
  uid: '1234567890',
  screenName: 'Example user',
  gender: null,
  birthday: null,
  location: null,
  education: null,
  workExperience: null,
  sunshineCredit: null,
  registeredAt: null,
  statusesCount: null,
  friendsCount: null,
  followersCount: null,
  description: null,
  profileUrl: null,
  avatarUrl: null,
  avatarHdUrl: null,
  weiboLevel: null,
  memberLevel: null,
  verified: 0,
  verifiedType: null,
  verifiedReason: null,
  scrapedAt: 1_751_846_400,
  updatedAt: 1_751_846_400,
} satisfies Partial<ApiUserProfile>;
const messageExample = {
  accountId: 'account-id',
  groupId: 'group-id',
  groupName: 'Example group',
  messageId: '5000123456789012',
  messageTime: 1_751_846_400,
  senderUid: '1234567890',
  senderName: 'Example user',
  senderAvatarUrl: null,
  senderProfileUrl: null,
  content: 'Example archived message',
  messageType: 1,
  subType: null,
  mediaType: null,
  recallStatus: null,
  isRecalled: false,
  isSystem: false,
  messageKind: 'user',
  assets: [],
} satisfies Partial<ApiMessage>;
const searchMessageExample = {
  ...messageExample,
  search: {
    score: 3.82,
    mode: 'lexical',
    lexicalScore: 3.82,
    semanticScore: null,
    snippet: 'Example archived message',
    highlights: [{ field: 'content', start: 0, end: 7, matchedText: 'Example' }],
  },
} satisfies Partial<ApiMessage>;

export const listAccountsContract = defineAiRouteContract('listAccounts', {
  method: 'GET',
  path: '/accounts',
  schema: {
    tags: ['accounts'],
    summary: 'List monitored accounts',
    description:
      'Returns a stable keyset page of account identifiers and aggregate group/message counts. Reuse nextCursor unchanged.',
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          default: 100,
          description: 'Maximum accounts in this page.',
        },
        cursor: accountCursorSchema,
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['accounts', 'nextCursor'],
        properties: {
          accounts: { type: 'array', items: accountSchema },
          nextCursor: {
            anyOf: [{ type: 'string' }, { type: 'null' }],
            description: 'Opaque cursor for the next listAccounts page; null means pagination is complete.',
          },
        },
      },
      400: apiErrorSchema,
    },
  },
  examples: {
    parameters: { ...parameterExamples('limit'), cursor: DEFAULT_ACCOUNT_CURSOR_EXAMPLE },
    success: { accounts: [accountExample], nextCursor: null },
  },
}) satisfies RouteContract;

export const listGroupsContract = defineAiRouteContract('listGroups', {
  method: 'GET',
  path: '/groups',
  schema: {
    tags: ['accounts'],
    summary: 'List groups with message coverage and crawl gap status',
    description:
      'Start group discovery here: use q to find a group by name across all owned accounts in one request; each result includes accountId/groupId, so listAccounts is not required first. Use hasOpenGap/openGapCount before completeness-sensitive summaries.',
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        accountId: {
          ...accountIdSchema,
          description: 'Optional account scope; omit it to list groups for every account.',
        },
        q: {
          ...nameLookupSchema,
          description:
            'Literal case-insensitive group-name substring; use this to resolve a group named by the user.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 1000,
          default: 200,
          description: 'Maximum groups in this page.',
        },
        cursor: groupCursorSchema,
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['groups', 'nextCursor'],
        properties: {
          groups: { type: 'array', items: groupSchema },
          nextCursor: {
            anyOf: [{ type: 'string' }, { type: 'null' }],
            description: 'Opaque cursor for the next listGroups page; null means pagination is complete.',
          },
        },
      },
      400: apiErrorSchema,
    },
  },
  examples: {
    parameters: {
      ...parameterExamples('accountId', 'limit'),
      q: 'Example',
      cursor: DEFAULT_GROUP_CURSOR_EXAMPLE,
    },
    success: { groups: [groupExample], nextCursor: null },
  },
}) satisfies RouteContract;

export const markGroupReadContract = defineAiRouteContract('markGroupRead', {
  method: 'POST',
  path: '/accounts/:accountId/groups/:groupId/read-position',
  schema: {
    'x-weibogroup-capability': 'reading',
    tags: ['accounts'],
    summary: 'Advance the owner’s group reading position',
    description:
      'Mark visible archive messages through messageId as read. The position advances monotonically across devices.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: { accountId: accountIdSchema, groupId: groupIdSchema },
    },
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['messageId'],
      properties: { messageId: messageIdSchema },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: Object.keys(readStateFields),
        properties: readStateFields,
      },
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { ...parameterExamples('accountId', 'groupId'), messageId: '5000123456789013' },
    errors: {
      404: {
        description: 'The visible message was not found in this owned group.',
        example: { code: 'MESSAGE_NOT_FOUND', error: 'Message not found' },
      },
    },
    success: {
      readMessageId: '5000123456789013',
      readMessageTime: 1700000000,
      unreadCount: 0,
      firstUnreadMessageId: null,
    },
  },
}) satisfies RouteContract;

export const markGroupAllReadContract = defineAiRouteContract('markGroupAllRead', {
  method: 'POST',
  path: '/accounts/:accountId/groups/:groupId/read-all',
  schema: {
    'x-weibogroup-capability': 'reading',
    tags: ['accounts'],
    summary: 'Mark all messages in a group as read',
    description:
      'Advance the owner’s group reading position to the latest visible archived message in the group.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: { accountId: accountIdSchema, groupId: groupIdSchema },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: Object.keys(readStateFields),
        properties: readStateFields,
      },
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: parameterExamples('accountId', 'groupId'),
    errors: {
      404: {
        description: 'The owned group was not found.',
        example: { code: 'GROUP_NOT_FOUND', error: 'Group not found' },
      },
    },
    success: {
      readMessageId: '5000123456789013',
      readMessageTime: 1700000000,
      unreadCount: 0,
      firstUnreadMessageId: null,
    },
  },
}) satisfies RouteContract;

export const listGroupMembersContract = defineAiRouteContract('listGroupMembers', {
  method: 'GET',
  path: '/accounts/:accountId/groups/:groupId/members',
  schema: {
    tags: ['users'],
    summary: "List a group's members",
    description:
      'Find a member by nickname or UID using q and limit=20 before searching their messages. Returns a filtered page and matching total; do not download a full roster just to resolve one person.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: { accountId: accountIdSchema, groupId: groupIdSchema },
    },
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        q: nameLookupSchema,
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 2000,
          default: 200,
          description: 'Maximum member profiles in this page.',
        },
        offset: offsetSchema,
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['members', 'total'],
        properties: {
          members: { type: 'array', items: userProfileSchema },
          total: {
            type: 'integer',
            description:
              'Total scraped profiles available for this account/group pair, not the upstream group member count.',
          },
        },
      },
    },
  },
  examples: {
    parameters: { ...parameterExamples('accountId', 'groupId', 'limit', 'offset'), q: 'Example' },
    success: { members: [userExample], total: 1 },
  },
}) satisfies RouteContract;

export const listUsersContract = defineAiRouteContract('listUsers', {
  method: 'GET',
  path: '/users',
  schema: {
    tags: ['users'],
    summary: 'List scraped user profiles',
    description:
      'Search profiles by nickname or UID with q instead of downloading all profiles. groupId is scoped by accountId; provide both when filtering to one group.',
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        accountId: {
          ...accountIdSchema,
          description: 'Optional account membership scope; required when groupId is present.',
        },
        groupId: groupIdSchema,
        q: listGroupMembersContract.schema.querystring.properties.q,
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 2000,
          default: 200,
          description: 'Maximum user profiles in this page.',
        },
        offset: offsetSchema,
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['users', 'total'],
        properties: { users: { type: 'array', items: userProfileSchema }, total: { type: 'integer' } },
      },
      400: apiErrorSchema,
    },
  },
  examples: {
    parameters: { ...parameterExamples('accountId', 'groupId', 'limit', 'offset'), q: 'Example' },
    success: { users: [userExample], total: 1 },
  },
}) satisfies RouteContract;

export const getUsersBatchContract = defineAiRouteContract('getUsersBatch', {
  method: 'POST',
  path: '/users/batch',
  schema: {
    'x-mcp-read-only': true,
    tags: ['users'],
    summary: 'Fetch multiple scraped user profiles in one request',
    description:
      'Returns profiles in the requested UID order and explicitly reports UIDs without a scraped profile.',
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['uids'],
      properties: {
        uids: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          uniqueItems: true,
          items: userIdSchema,
          description: 'Up to 200 unique UIDs obtained from member or message responses.',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['users', 'missingUids'],
        properties: {
          users: { type: 'array', items: userProfileSchema },
          missingUids: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
  examples: { success: { users: [userExample], missingUids: [] } },
}) satisfies RouteContract;

export const getUserProfileContract = defineAiRouteContract('getUserProfile', {
  method: 'GET',
  path: '/users/:uid',
  schema: {
    tags: ['users'],
    summary: 'Get one scraped user profile',
    description: 'Looks up one globally unique Weibo uid and returns 404 when no profile has been scraped.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['uid'],
      properties: { uid: userIdSchema },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['user'],
        properties: { user: userProfileSchema },
      },
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: parameterExamples('uid'),
    success: { user: userExample },
    errors: {
      404: {
        description: 'No scraped profile exists for the requested uid.',
        example: { code: 'USER_NOT_FOUND', error: 'User not found' },
      },
    },
  },
}) satisfies RouteContract;

export const searchMessagesContract = defineAiRouteContract('searchMessages', {
  method: 'GET',
  path: '/messages',
  schema: {
    tags: ['messages'],
    summary: 'List/search messages with cursor pagination',
    description:
      'Search archived messages after discovering accountId/groupId with listAccounts/listGroups. Check hasOpenGap before completeness-sensitive summaries. Prefer raw=0 and chronological time sorting. Set includeSearchMetadata=false when only message records are needed; use getMessageTimeline for counts instead of downloading all matching messages. Each request returns one page. For further results pass nextCursor as cursor with identical filters, searchMode, sort and order. A null nextCursor ends pagination. Check pagination.complete and pagination.truncated before describing the result as complete. Dates use the configured application timezone. semantic/hybrid first pages explicitly report whether vector search applied or fell back to lexical ranking and whether the bounded candidate window was truncated; candidate results are discovery evidence, not proof of full archive coverage.',
    querystring: { type: 'object', additionalProperties: false, properties: messageQueryProperties },
    response: { 200: messagePageSchema, 400: apiErrorSchema, 503: apiErrorSchema },
  },
  examples: {
    parameters: parameterExamples(
      'accountId',
      'groupId',
      'senderUid',
      'q',
      'from',
      'to',
      'limit',
      'cursor',
      'order',
      'sort',
      'searchMode',
      'raw',
      'includeSearchMetadata',
    ),
    success: {
      messages: [searchMessageExample],
      nextCursor: null,
      pagination: { complete: true, pagesFetched: 1, returnedMessageCount: 1, truncated: false },
      search: {
        requestedMode: 'lexical',
        appliedMode: 'lexical',
        semanticApplied: false,
        fallbackReason: null,
        embeddingModel: null,
        candidateLimit: null,
        semanticCandidateCount: 0,
        candidateSetTruncated: false,
      },
    },
    errors: {
      503: {
        description:
          'The database is temporarily unavailable (DATABASE_UNAVAILABLE, retry after Retry-After), or a semantic/hybrid cursor cannot continue while the embedding provider is unavailable.',
        example: {
          code: 'SEMANTIC_SEARCH_UNAVAILABLE',
          error: 'Semantic search is temporarily unavailable; retry this cursor later',
        },
      },
    },
  },
}) satisfies RouteContract;

export const getMessagesBatchContract = defineAiRouteContract('getMessagesBatch', {
  method: 'POST',
  path: '/messages/batch',
  schema: {
    'x-mcp-read-only': true,
    tags: ['messages'],
    summary: 'Fetch multiple messages in one request',
    description:
      'Returns non-deleted messages in the requested key order and explicitly reports keys that were not found.',
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['keys'],
      properties: {
        keys: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          uniqueItems: true,
          items: messageResourceKeySchema,
          description: 'Up to 200 unique account/group/message composite keys.',
        },
        raw: {
          type: 'boolean',
          default: false,
          description:
            'Boolean flag (unlike searchMessages raw="0"|"1"); keep false unless rawJson is required for a small known key set.',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['messages', 'missing'],
        properties: {
          messages: { type: 'array', items: messageSchema },
          missing: { type: 'array', items: messageResourceKeySchema },
        },
      },
    },
  },
  examples: { success: { messages: [messageExample], missing: [] } },
}) satisfies RouteContract;

export const getAssetsBatchContract = defineAiRouteContract('getAssetsBatch', {
  method: 'POST',
  path: '/assets/batch',
  schema: {
    'x-mcp-read-only': true,
    tags: ['messages'],
    summary: 'Fetch multiple attachment metadata records in one request',
    description:
      'Returns attachment metadata in request order. Asset keys are message-scoped and must include assetType.',
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['keys'],
      properties: {
        keys: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          uniqueItems: true,
          items: assetResourceKeySchema,
          description: 'Up to 200 unique attachment composite keys returned by message operations.',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['assets', 'missing'],
        properties: {
          assets: { type: 'array', items: assetSchema },
          missing: { type: 'array', items: assetResourceKeySchema },
        },
      },
    },
  },
  examples: { success: { assets: [], missing: [] } },
}) satisfies RouteContract;

export const getMessageContextContract = defineAiRouteContract('getMessageContext', {
  method: 'GET',
  path: '/messages/context',
  schema: {
    tags: ['messages'],
    summary: 'Fetch messages around a target message',
    description:
      'Returns the target plus bounded older/newer context in chronological order; use this to verify citations.',
    querystring: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId', 'messageId'],
      properties: {
        accountId: accountIdSchema,
        groupId: groupIdSchema,
        messageId: messageIdSchema,
        before: {
          type: 'integer',
          minimum: 0,
          maximum: 200,
          default: 30,
          description: 'Maximum number of messages before the target.',
        },
        after: {
          type: 'integer',
          minimum: 0,
          maximum: 200,
          default: 30,
          description: 'Maximum number of messages after the target.',
        },
        raw: {
          type: 'string',
          enum: ['0', '1'],
          default: '0',
          description: 'Set to 1 to include each message rawJson payload.',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['messages', 'targetMessageId'],
        properties: {
          messages: { type: 'array', items: messageSchema },
          targetMessageId: { type: 'string' },
        },
      },
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: parameterExamples('accountId', 'groupId', 'messageId', 'before', 'after', 'raw'),
    success: { messages: [messageExample], targetMessageId: messageExample.messageId },
    errors: {
      404: {
        description: 'The target message does not exist in the requested account/group scope.',
        example: { code: 'MESSAGE_NOT_FOUND', error: 'Target message was not found' },
      },
    },
  },
}) satisfies RouteContract;

export const getMessageWindowContract = defineAiRouteContract('getMessageWindow', {
  method: 'GET',
  path: '/messages/window',
  schema: {
    tags: ['messages'],
    summary: 'Fetch older or newer messages relative to a message ID',
    description:
      'beforeMessageId and afterMessageId are message IDs, not an opaque nextCursor, and are mutually exclusive. The anchor message itself is not returned; omit both anchors for the latest window.',
    querystring: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: {
        accountId: accountIdSchema,
        groupId: groupIdSchema,
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          default: 80,
          description: 'Maximum messages in this window.',
        },
        beforeMessageId: {
          ...messageIdSchema,
          description: 'Return messages older than this ID; mutually exclusive with afterMessageId.',
        },
        afterMessageId: {
          ...messageIdSchema,
          description: 'Return messages newer than this ID; mutually exclusive with beforeMessageId.',
        },
        afterMessageTime: {
          type: 'integer',
          minimum: 0,
          maximum: 2147483647,
          description:
            'Unix seconds of the saved afterMessageId. Together they resume in chronological order even if the anchor was deleted.',
        },
        senderUid: {
          ...userIdSchema,
          description: 'Optional sender scope applied to both the cursor lookup and returned messages.',
        },
      },
    },
    response: { 200: arrayEnvelopeSchema('messages', messageSchema), 400: apiErrorSchema },
  },
  examples: {
    parameters: parameterExamples(
      'accountId',
      'groupId',
      'limit',
      'beforeMessageId',
      'afterMessageId',
      'afterMessageTime',
      'senderUid',
    ),
    success: { messages: [messageExample] },
  },
}) satisfies RouteContract;

export const findFirstMessageInRangeContract = defineAiRouteContract('findFirstMessageInRange', {
  method: 'GET',
  path: '/messages/jump',
  schema: {
    tags: ['messages'],
    summary: 'Find the first message in a date range',
    description:
      'Returns the chronologically earliest matching message ID, or null when the account/group has no message in the range.',
    querystring: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId', 'from', 'to'],
      properties: {
        accountId: accountIdSchema,
        groupId: groupIdSchema,
        from: fromDaySchema,
        to: toDaySchema,
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['messageId'],
        properties: { messageId: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
      },
      400: apiErrorSchema,
    },
  },
  examples: {
    parameters: parameterExamples('accountId', 'groupId', 'from', 'to'),
    success: { messageId: messageExample.messageId },
  },
}) satisfies RouteContract;

export const getMessageTimelineContract = defineAiRouteContract('getMessageTimeline', {
  method: 'GET',
  path: '/messages/timeline',
  schema: {
    tags: ['messages', 'analytics'],
    summary: 'Message volume timeline with the same filters as message search',
    description:
      'Counts matching non-deleted messages in chronological calendar buckets using the configured application timezone.',
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        period: periodSchema,
        accountId: accountIdSchema,
        groupId: groupIdSchema,
        senderUid: userIdSchema,
        q: {
          type: 'string',
          minLength: 1,
          maxLength: 500,
          pattern: NO_CONTROL_CHARACTERS_PATTERN,
          description:
            'Non-blank expression search over content and sender. Supports quoted phrases with \\\" escapes, AND/OR/NOT (or &&/||/!), parentheses, implicit AND, from:<sender> (for example from:user && "keyword"), and msgtype:<img|video|file|audio|link|emoticon|hongbao|weibo_status|system|recall|text>. Unknown msgtype values are invalid. NOT has highest precedence, then AND, then OR.',
        },
        from: fromDaySchema,
        to: toDaySchema,
      },
    },
    response: { 200: arrayEnvelopeSchema('buckets', timeBucketSchema), 400: apiErrorSchema },
  },
  examples: {
    parameters: parameterExamples('period', 'accountId', 'groupId', 'senderUid', 'q', 'from', 'to'),
    success: { buckets: [{ label: '2026-07-01', count: 42 }] },
  },
}) satisfies RouteContract;

export const sendGroupMessageContract = defineAiRouteContract('sendGroupMessage', {
  method: 'POST',
  path: '/accounts/:accountId/groups/:groupId/messages',
  schema: {
    tags: ['messages'],
    summary: 'Send a text message to a group',
    description:
      'Sends a text message to the given owned group through the archived account session. ' +
      'To mention a member, include @ followed by their Weibo screenName and a space in content. ' +
      'A successful response means Weibo accepted the message; archive reconciliation completes asynchronously. ' +
      'Only works for accounts owned by the API token user.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: {
        accountId: {
          ...nonBlankIdentifierSchema,
          description: 'The account to send from (owned by the API token user).',
        },
        groupId: { ...nonBlankIdentifierSchema, description: 'The group to send into.' },
      },
    },
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['content'],
      properties: { content: { type: 'string', minLength: 1, maxLength: MAX_MESSAGE_CONTENT_LENGTH } },
    },
    response: { 200: { type: 'object', properties: { ok: { type: 'boolean' }, event: openObjectSchema } } },
  },
  examples: {
    parameters: { accountId: 'account-id', groupId: 'group-id' },
    success: {
      ok: true,
      event: {
        type: 'group-updated',
        accountId: 'account-id',
        groupId: 'group-id',
        newestMessageId: '5000123456789012',
        source: 'viewer-send',
      },
    },
  },
}) satisfies RouteContract;

export const sendGroupImageContract = defineAiRouteContract('sendGroupImage', {
  method: 'POST',
  path: '/accounts/:accountId/groups/:groupId/messages/image',
  schema: {
    tags: ['messages'],
    summary: 'Upload and send an image to a group',
    description:
      'Uploads a base64-encoded image and sends it to the given owned group through the archived account session. ' +
      'A successful response means Weibo accepted the message; archive reconciliation completes asynchronously. ' +
      'Only works for accounts owned by the API token user.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: {
        accountId: {
          ...nonBlankIdentifierSchema,
          description: 'The account to send from (owned by the API token user).',
        },
        groupId: { ...nonBlankIdentifierSchema, description: 'The group to send into.' },
      },
    },
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['image', 'fileName'],
      properties: {
        image: { type: 'string', description: 'Base64-encoded image bytes' },
        fileName: { type: 'string', minLength: 1, maxLength: 255 },
      },
    },
    response: { 200: { type: 'object', properties: { ok: { type: 'boolean' }, event: openObjectSchema } } },
  },
  examples: {
    parameters: { accountId: 'account-id', groupId: 'group-id' },
    success: {
      ok: true,
      event: {
        type: 'group-updated',
        accountId: 'account-id',
        groupId: 'group-id',
        newestMessageId: '5000123456789012',
        source: 'viewer-send',
      },
    },
  },
}) satisfies RouteContract;

export const sendGroupVideoContract = defineAiRouteContract('sendGroupVideo', {
  method: 'POST',
  path: '/accounts/:accountId/groups/:groupId/messages/video',
  schema: {
    'x-mcp-enabled': false,
    tags: ['messages'],
    summary: 'Upload and send a video to a group',
    description:
      'Accepts one MP4 video plus optional width, height, and duration multipart fields. Weibo requires videos under 100 MiB ' +
      'and shorter than 5 minutes. A successful response means Weibo accepted the message; archive reconciliation completes ' +
      'asynchronously. Only works for accounts owned by the authenticated user.',
    consumes: ['multipart/form-data'],
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'The account to send from.' },
        groupId: { ...nonBlankIdentifierSchema, description: 'The group to send into.' },
      },
    },
    response: {
      200: { type: 'object', properties: { ok: { type: 'boolean' }, event: openObjectSchema } },
      400: apiErrorSchema,
      404: apiErrorSchema,
      413: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id', groupId: 'group-id' },
    success: {
      ok: true,
      event: {
        type: 'group-updated',
        accountId: 'account-id',
        groupId: 'group-id',
        newestMessageId: '5000123456789012',
        source: 'viewer-send',
      },
    },
    errors: {
      404: {
        description: 'The sending account does not exist or is not owned by the authenticated user.',
        example: { code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' },
      },
      413: {
        description: "The uploaded video exceeds Weibo chat's 100 MiB limit.",
        example: { code: 'FST_REQ_FILE_TOO_LARGE', error: 'request file too large' },
      },
    },
  },
}) satisfies RouteContract;

export const sendGroupFileContract = defineAiRouteContract('sendGroupFile', {
  method: 'POST',
  path: '/accounts/:accountId/groups/:groupId/messages/file',
  schema: {
    'x-mcp-enabled': false,
    tags: ['messages'],
    summary: 'Upload and send a file to a group',
    description:
      'Accepts one file multipart part plus an optional fileName field (up to 100 MiB). ' +
      'A successful response means Weibo accepted the message; archive reconciliation completes ' +
      'asynchronously. Only works for accounts owned by the authenticated user.',
    consumes: ['multipart/form-data'],
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'The account to send from.' },
        groupId: { ...nonBlankIdentifierSchema, description: 'The group to send into.' },
      },
    },
    response: {
      200: { type: 'object', properties: { ok: { type: 'boolean' }, event: openObjectSchema } },
      400: apiErrorSchema,
      404: apiErrorSchema,
      413: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id', groupId: 'group-id' },
    success: {
      ok: true,
      event: {
        type: 'group-updated',
        accountId: 'account-id',
        groupId: 'group-id',
        newestMessageId: '5000123456789012',
        source: 'viewer-send',
      },
    },
    errors: {
      404: {
        description: 'The sending account does not exist or is not owned by the authenticated user.',
        example: { code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' },
      },
      413: {
        description: "The uploaded file exceeds Weibo chat's 100 MiB limit.",
        example: { code: 'FST_REQ_FILE_TOO_LARGE', error: 'request file too large' },
      },
    },
  },
}) satisfies RouteContract;

export const recallGroupMessageContract = defineAiRouteContract('recallGroupMessage', {
  method: 'POST',
  path: '/accounts/:accountId/groups/:groupId/messages/:messageId/recall',
  schema: {
    'x-mcp-destructive': true,
    tags: ['messages'],
    summary: 'Recall a message sent by the current account',
    description:
      'Recalls (withdraws) a previously sent group-chat message through the archived account session. ' +
      'Only the message sender can recall their own message. ' +
      'A successful response means Weibo accepted the recall; archive reconciliation completes asynchronously. ' +
      'Only works for accounts owned by the authenticated user.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId', 'messageId'],
      properties: {
        accountId: {
          ...nonBlankIdentifierSchema,
          description: 'The account that sent the message (owned by the API token user).',
        },
        groupId: { ...nonBlankIdentifierSchema, description: 'The group the message was sent to.' },
        messageId: { ...messageIdSchema, description: 'The message ID to recall.' },
      },
    },
    response: {
      200: { type: 'object', properties: { ok: { type: 'boolean' }, event: openObjectSchema } },
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id', groupId: 'group-id', messageId: '5000123456789012' },
    success: {
      ok: true,
      event: { type: 'group-updated', accountId: 'account-id', groupId: 'group-id', source: 'viewer-recall' },
    },
    errors: {
      404: {
        description: 'The sending account does not exist or is not owned by the authenticated user.',
        example: { code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' },
      },
    },
  },
}) satisfies RouteContract;

export const sendGroupAttitudeContract = defineAiRouteContract('sendGroupAttitude', {
  method: 'POST',
  path: '/accounts/:accountId/groups/:groupId/messages/:messageId/attitude',
  schema: {
    tags: ['messages'],
    summary: 'Add or cancel an emoji attitude on a group message',
    description:
      'Sends or cancels a Weibo groupchat emoji reaction (attitude) on a message through the archived account session. ' +
      'Only works for accounts owned by the API token user.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId', 'messageId'],
      properties: {
        accountId: {
          ...nonBlankIdentifierSchema,
          description: 'The account to react from (owned by the API token user).',
        },
        groupId: { ...nonBlankIdentifierSchema, description: 'The group containing the message.' },
        messageId: { ...messageIdSchema, description: 'The message ID to react to.' },
      },
    },
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['attitude'],
      properties: {
        attitude: {
          type: 'string',
          minLength: 1,
          maxLength: 32,
          pattern: '^[^\\[\\]\\r\\n]+$',
          description: 'Weibo official emoji name without square brackets (for example 赞, 哈哈, 心, doge).',
        },
        type: {
          type: 'integer',
          minimum: 1,
          maximum: 2,
          description: '1 to add the attitude (default), 2 to cancel it.',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          attitude: { type: 'string' },
          type: { type: 'integer' },
          event: openObjectSchema,
        },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id', groupId: 'group-id', messageId: '5000123456789012' },
    success: {
      ok: true,
      attitude: '赞',
      type: 1,
      event: {
        type: 'group-updated',
        accountId: 'account-id',
        groupId: 'group-id',
        source: 'viewer-attitude',
      },
    },
  },
}) satisfies RouteContract;

export const sendDirectMessageContract = defineAiRouteContract('sendDirectMessage', {
  method: 'POST',
  path: '/accounts/:accountId/direct-messages',
  schema: {
    tags: ['messages'],
    summary: 'Send a direct message to a Weibo user',
    description:
      'Sends a private 1-on-1 text direct message to a Weibo user UID through the archived account session. ' +
      'Only works for accounts owned by the API token user.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: {
          ...nonBlankIdentifierSchema,
          description: 'The account to send from (owned by the API token user).',
        },
      },
    },
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['uid', 'content'],
      properties: {
        uid: {
          type: 'string',
          minLength: 1,
          maxLength: 32,
          pattern: '^[0-9]+$',
          description: 'Numeric Weibo user UID of the recipient.',
        },
        content: {
          type: 'string',
          minLength: 1,
          maxLength: 2000,
          description: 'Direct message text content.',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          uid: { type: 'string' },
          mid: { type: 'string' },
        },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id' },
    success: { ok: true, uid: '1234567890', mid: '5000123456789012' },
  },
}) satisfies RouteContract;

export const sendDirectMessageImageContract = defineAiRouteContract('sendDirectMessageImage', {
  method: 'POST',
  path: '/accounts/:accountId/direct-messages/image',
  schema: {
    tags: ['messages'],
    summary: 'Upload and send an image direct message to a Weibo user',
    description:
      'Uploads a base64-encoded image and sends it as a private 1-on-1 direct message to a Weibo user UID ' +
      'through the archived account session. Only works for accounts owned by the API token user.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: {
          ...nonBlankIdentifierSchema,
          description: 'The account to send from (owned by the API token user).',
        },
      },
    },
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['uid', 'image', 'fileName'],
      properties: {
        uid: {
          type: 'string',
          minLength: 1,
          maxLength: 32,
          pattern: '^[0-9]+$',
          description: 'Numeric Weibo user UID of the recipient.',
        },
        image: { type: 'string', description: 'Base64-encoded image bytes.' },
        fileName: { type: 'string', minLength: 1, maxLength: 255, description: 'Image filename.' },
      },
    },
    response: {
      200: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          uid: { type: 'string' },
          mid: { type: 'string' },
        },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
      413: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id' },
    success: { ok: true, uid: '1234567890', mid: '5000123456789012' },
  },
}) satisfies RouteContract;

export const sendDirectMessageFileContract = defineAiRouteContract('sendDirectMessageFile', {
  method: 'POST',
  path: '/accounts/:accountId/direct-messages/file',
  schema: {
    'x-mcp-enabled': false,
    tags: ['messages'],
    summary: 'Upload and send a file direct message to a Weibo user',
    description:
      'Accepts one file multipart part plus uid and optional fileName fields (up to 100 MiB) and sends it as a ' +
      'private 1-on-1 direct message to a Weibo user UID through the archived account session. ' +
      'Only works for accounts owned by the authenticated user.',
    consumes: ['multipart/form-data'],
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: {
          ...nonBlankIdentifierSchema,
          description: 'The account to send from (owned by the API token user).',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          uid: { type: 'string' },
          mid: { type: 'string' },
          fid: { type: 'string' },
        },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
      413: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id' },
    success: { ok: true, uid: '1234567890', mid: '5000123456789012', fid: '5000123456789013' },
  },
}) satisfies RouteContract;

export const listDirectMessageContactsContract = defineAiRouteContract('listDirectMessageContacts', {
  method: 'GET',
  path: '/accounts/:accountId/direct-messages/contacts',
  schema: {
    tags: ['messages'],
    summary: 'List direct message contacts for an account',
    description:
      'Fetches the active 1-on-1 direct message conversation contacts from Weibo using the saved account session, ' +
      'with short-lived response caching unless refresh=1 is passed.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: {
          ...nonBlankIdentifierSchema,
          description: 'The account whose direct message contacts should be fetched.',
        },
      },
    },
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        count: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum number of recent contacts to request from Weibo (1-200).',
        },
        refresh: {
          type: 'string',
          enum: ['0', '1'],
          description: 'Pass 1 to trigger a live Weibo sync into PostgreSQL before reading.',
        },
        q: {
          type: 'string',
          maxLength: 200,
          description: 'Optional offline keyword filter across contact name, UID, or persisted DM messages.',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        properties: {
          contacts: { type: 'array', items: openObjectSchema },
        },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id', count: 100 },
    success: {
      contacts: [
        {
          uid: '1234567890',
          screenName: '张三',
          avatarUrl: 'https://tvax1.sinaimg.cn/default/images/default_avatar_male_180.gif',
          lastMessage: '你好',
          lastMessageTime: 1700000000,
          unreadCount: 1,
        },
      ],
    },
  },
}) satisfies RouteContract;

export const listDirectMessagesContract = defineAiRouteContract('listDirectMessages', {
  method: 'GET',
  path: '/accounts/:accountId/direct-messages/:uid/messages',
  schema: {
    tags: ['messages'],
    summary: 'Fetch 1-on-1 direct message history with a Weibo user',
    description:
      'Fetches chronological direct messages exchanged between the given owned account and target Weibo user UID, ' +
      'supporting pagination via maxId.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'uid'],
      properties: {
        accountId: {
          ...nonBlankIdentifierSchema,
          description: 'The account reading the direct message thread.',
        },
        uid: {
          type: 'string',
          minLength: 1,
          maxLength: 32,
          pattern: '^[0-9]+$',
          description: 'Numeric Weibo user UID of the peer.',
        },
      },
    },
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        maxId: {
          type: 'string',
          minLength: 1,
          maxLength: 32,
          pattern: '^[0-9]+$',
          description: 'Exclusive or inclusive cursor message ID for loading older direct messages.',
        },
        count: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum number of messages per page (1-100).',
        },
        refresh: {
          type: 'string',
          enum: ['0', '1'],
          description: 'Pass 1 to sync latest direct messages from Weibo before reading PostgreSQL.',
        },
        backfill: {
          type: 'string',
          enum: ['0', '1'],
          description: 'Pass 1 to fetch older direct messages from Weibo when local archive is exhausted.',
        },
        q: {
          type: 'string',
          maxLength: 200,
          description: 'Optional offline keyword filter inside this direct message thread.',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        properties: {
          messages: { type: 'array', items: openObjectSchema },
          nextMaxId: { type: ['string', 'null'] },
          selfUid: { type: ['string', 'null'] },
          canBackfill: { type: 'boolean' },
        },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id', uid: '1234567890', count: 30 },
    success: {
      messages: [
        {
          messageId: '5000123456789012',
          senderUid: '1234567890',
          senderName: '张三',
          content: '你好',
          messageTime: 1700000000,
          assets: [],
        },
      ],
      nextMaxId: null,
      selfUid: '9999999999',
      canBackfill: true,
    },
  },
}) satisfies RouteContract;

export const markDirectMessageReadContract = defineAiRouteContract('markDirectMessageRead', {
  method: 'POST',
  path: '/accounts/:accountId/direct-messages/:uid/read',
  schema: {
    tags: ['messages'],
    summary: 'Mark a direct message thread as read',
    description:
      'Clears the stored unread counter for the given 1-on-1 direct message peer under an owned account.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'uid'],
      properties: {
        accountId: {
          ...nonBlankIdentifierSchema,
          description: 'The account owning the direct message thread.',
        },
        uid: {
          type: 'string',
          minLength: 1,
          maxLength: 32,
          pattern: '^[0-9]+$',
          description: 'Numeric Weibo user UID of the peer.',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          uid: { type: 'string' },
          unreadCount: { type: 'integer' },
        },
      },
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id', uid: '1234567890' },
    success: { ok: true, uid: '1234567890', unreadCount: 0 },
  },
}) satisfies RouteContract;

export const recallDirectMessageContract = defineAiRouteContract('recallDirectMessage', {
  method: 'POST',
  path: '/accounts/:accountId/direct-messages/:messageId/recall',
  schema: {
    'x-mcp-destructive': true,
    tags: ['messages'],
    summary: 'Recall a direct message sent by the current account',
    description:
      'Recalls (withdraws) a previously sent 1-on-1 direct message through the archived account session. ' +
      'Weibo only allows recalling messages within 3 minutes.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'messageId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'Account owning the direct message.' },
        messageId: {
          type: 'string',
          minLength: 1,
          maxLength: 32,
          pattern: '^[0-9]+$',
          description: 'Numeric direct message ID to recall.',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        required: ['ok', 'mid'],
        properties: { ok: { type: 'boolean' }, mid: { type: 'string' } },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id', messageId: '5000123456789012' },
    success: { ok: true, mid: '5000123456789012' },
  },
}) satisfies RouteContract;

export const sendDirectMessageVideoContract = defineAiRouteContract('sendDirectMessageVideo', {
  method: 'POST',
  path: '/accounts/:accountId/direct-messages/video',
  schema: {
    'x-mcp-enabled': false,
    tags: ['messages'],
    summary: 'Upload and send an MP4 video direct message to a Weibo user',
    description:
      'Accepts one MP4 video multipart part plus uid and optional width, height, and duration fields ' +
      '(under 100 MiB and shorter than 5 minutes) and sends it as a 1-on-1 direct message.',
    consumes: ['multipart/form-data'],
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'The account to send from.' },
      },
    },
    response: {
      200: {
        type: 'object',
        required: ['ok', 'uid', 'mid', 'fid'],
        properties: {
          ok: { type: 'boolean' },
          uid: { type: 'string' },
          mid: { type: 'string' },
          fid: { type: 'string' },
        },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
      413: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id' },
    success: { ok: true, uid: '1234567890', mid: '5000123456789012', fid: '5000123456789013' },
  },
}) satisfies RouteContract;

const weiboUserSummarySchema = {
  type: 'object',
  additionalProperties: true,
  required: ['uid', 'screenName', 'avatarUrl', 'verified', 'description'],
  properties: {
    uid: { type: 'string' },
    screenName: { type: 'string' },
    avatarUrl: { type: 'string' },
    verified: { type: 'boolean' },
    description: { type: 'string' },
  },
} as const;

export const listBilateralFriendsContract = defineAiRouteContract('listBilateralFriends', {
  method: 'GET',
  path: '/accounts/:accountId/friends/bilateral',
  schema: {
    tags: ['users'],
    summary: 'List bilateral friends for an account from Weibo',
    description: 'Fetches mutual-follow friends from Weibo WebIM for starting direct messages.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'Account identifier.' },
      },
    },
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        q: { type: 'string', maxLength: 200, description: 'Optional filter by nickname or UID.' },
      },
    },
    response: {
      200: {
        type: 'object',
        required: ['friends'],
        properties: {
          friends: { type: 'array', items: weiboUserSummarySchema },
        },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id' },
    success: {
      friends: [{ uid: '1234567890', screenName: '张三', avatarUrl: '', verified: false, description: '' }],
    },
  },
}) satisfies RouteContract;

export const lookupWeiboUserContract = defineAiRouteContract('lookupWeiboUser', {
  method: 'GET',
  path: '/accounts/:accountId/weibo-users/lookup',
  schema: {
    tags: ['users'],
    summary: 'Look up a Weibo user by UID or screen name',
    description: 'Queries Weibo WebIM user profile by numeric UID or nickname.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'Account identifier.' },
      },
    },
    querystring: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        uid: { type: 'string', minLength: 1, maxLength: 32, pattern: '^[0-9]+$' },
        screenName: { type: 'string', minLength: 1, maxLength: 100, pattern: NO_CONTROL_CHARACTERS_PATTERN },
      },
    },
    response: {
      200: {
        type: 'object',
        required: ['user'],
        properties: { user: weiboUserSummarySchema },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id', uid: '1234567890' },
    success: {
      user: { uid: '1234567890', screenName: '张三', avatarUrl: '', verified: false, description: '' },
    },
  },
}) satisfies RouteContract;

export const setConversationPinContract = defineAiRouteContract('setConversationPin', {
  method: 'POST',
  path: '/accounts/:accountId/conversations/pin',
  schema: {
    tags: ['messages'],
    summary: 'Pin or unpin a group or direct message conversation on Weibo',
    description: 'Calls Weibo add_top_contact / delete_top_contact for a DM UID or group ID.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'Account identifier.' },
      },
    },
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['targetType', 'targetId', 'pinned'],
      properties: {
        targetType: { type: 'string', enum: ['dm', 'group'] },
        targetId: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[0-9]+$' },
        pinned: { type: 'boolean' },
      },
    },
    response: {
      200: {
        type: 'object',
        required: ['ok', 'targetType', 'targetId', 'pinned'],
        properties: {
          ok: { type: 'boolean' },
          targetType: { type: 'string', enum: ['dm', 'group'] },
          targetId: { type: 'string' },
          pinned: { type: 'boolean' },
        },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id' },
    success: { ok: true, targetType: 'dm', targetId: '1234567890', pinned: true },
  },
}) satisfies RouteContract;

export const getGroupNotificationSettingContract = defineAiRouteContract('getGroupNotificationSetting', {
  method: 'GET',
  path: '/accounts/:accountId/groups/:groupId/notification-setting',
  schema: {
    tags: ['accounts'],
    summary: 'Get mute/notification setting for a Weibo group',
    description: 'Queries Weibo WebIM group push setting and returns whether the group is muted.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'Account identifier.' },
        groupId: { ...nonBlankIdentifierSchema, description: 'Group identifier.' },
      },
    },
    response: {
      200: {
        type: 'object',
        required: ['ok', 'groupId', 'muted'],
        properties: { ok: { type: 'boolean' }, groupId: { type: 'string' }, muted: { type: 'boolean' } },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id', groupId: 'group-id' },
    success: { ok: true, groupId: 'group-id', muted: false },
  },
}) satisfies RouteContract;

export const setGroupNotificationSettingContract = defineAiRouteContract('setGroupNotificationSetting', {
  method: 'POST',
  path: '/accounts/:accountId/groups/:groupId/notification-setting',
  schema: {
    tags: ['accounts'],
    summary: 'Set mute/notification setting for a Weibo group',
    description: 'Updates Weibo WebIM group message notification/mute setting.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'Account identifier.' },
        groupId: { ...nonBlankIdentifierSchema, description: 'Group identifier.' },
      },
    },
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['muted'],
      properties: {
        muted: { type: 'boolean' },
      },
    },
    response: {
      200: {
        type: 'object',
        required: ['ok', 'groupId', 'muted'],
        properties: { ok: { type: 'boolean' }, groupId: { type: 'string' }, muted: { type: 'boolean' } },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id', groupId: 'group-id' },
    success: { ok: true, groupId: 'group-id', muted: true },
  },
}) satisfies RouteContract;

export const checkDirectMessageBlockContract = defineAiRouteContract('checkDirectMessageBlock', {
  method: 'GET',
  path: '/accounts/:accountId/direct-messages/block-status',
  schema: {
    tags: ['messages'],
    summary: 'Check direct message block status for users and/or unfollowed public messages',
    description: 'Queries Weibo direct message block state for up to 50 UIDs and optionally public unfollowed block state.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'Account identifier.' },
      },
    },
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        uids: { type: 'string', minLength: 1, maxLength: 1600, pattern: '^[0-9]+(?:,[0-9]+){0,49}$' },
        includePublic: { type: 'string', enum: ['0', '1'] },
      },
    },
    response: {
      200: {
        type: 'object',
        required: ['users', 'publicBlocked'],
        properties: {
          users: {
            type: 'object',
            additionalProperties: {
              type: 'object',
              additionalProperties: true,
              required: ['blocked', 'blockedInteractive'],
              properties: {
                blocked: { type: 'boolean' },
                blockedInteractive: { type: 'boolean' },
              },
            },
          },
          publicBlocked: { anyOf: [{ type: 'boolean' }, { type: 'null' }] },
        },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id', uids: '1234567890', includePublic: '1' },
    success: { users: { '1234567890': { blocked: false, blockedInteractive: false } }, publicBlocked: false },
  },
}) satisfies RouteContract;

export const setDirectMessageBlockContract = defineAiRouteContract('setDirectMessageBlock', {
  method: 'POST',
  path: '/accounts/:accountId/direct-messages/block',
  schema: {
    'x-mcp-destructive': true,
    tags: ['messages'],
    summary: 'Block or unblock direct messages from specific users',
    description: 'Calls Weibo block_batch / unblock_batch for 1 to 50 numeric UIDs.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'Account identifier.' },
      },
    },
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['uids', 'blocked'],
      properties: {
        uids: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: { type: 'string', minLength: 1, maxLength: 32, pattern: '^[0-9]+$' },
        },
        blocked: { type: 'boolean' },
      },
    },
    response: {
      200: {
        type: 'object',
        required: ['ok', 'blocked', 'uids'],
        properties: { ok: { type: 'boolean' }, blocked: { type: 'boolean' }, uids: { type: 'array', items: { type: 'string' } } },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id' },
    success: { ok: true, blocked: true, uids: ['1234567890'] },
  },
}) satisfies RouteContract;

export const setPublicDirectMessageBlockContract = defineAiRouteContract('setPublicDirectMessageBlock', {
  method: 'POST',
  path: '/accounts/:accountId/direct-messages/public/block-all',
  schema: {
    'x-mcp-destructive': true,
    tags: ['messages'],
    summary: 'Block or unblock all unfollowed direct messages',
    description: 'Toggles Weibo global blocking for unfollowed (public) direct messages.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'Account identifier.' },
      },
    },
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['blocked'],
      properties: {
        blocked: { type: 'boolean' },
      },
    },
    response: {
      200: {
        type: 'object',
        required: ['ok', 'blocked'],
        properties: { ok: { type: 'boolean' }, blocked: { type: 'boolean' } },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id' },
    success: { ok: true, blocked: true },
  },
}) satisfies RouteContract;

export const deleteDirectMessageContract = defineAiRouteContract('deleteDirectMessage', {
  method: 'POST',
  path: '/accounts/:accountId/direct-messages/:messageId/destroy',
  schema: {
    'x-mcp-destructive': true,
    tags: ['messages'],
    summary: 'Delete a direct message from Weibo and local cache',
    description: 'Calls Weibo direct_messages/destroy.json and deletes the persisted direct message row.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'messageId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'Account identifier.' },
        messageId: {
          type: 'string',
          minLength: 1,
          maxLength: 32,
          pattern: '^[0-9]+$',
          description: 'Numeric direct message ID.',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        required: ['ok', 'mid'],
        properties: { ok: { type: 'boolean' }, mid: { type: 'string' } },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id', messageId: '5000123456789012' },
    success: { ok: true, mid: '5000123456789012' },
  },
}) satisfies RouteContract;

export const destroyAllPublicDirectMessagesContract = defineAiRouteContract('destroyAllPublicDirectMessages', {
  method: 'POST',
  path: '/accounts/:accountId/direct-messages/public/destroy-all',
  schema: {
    'x-mcp-destructive': true,
    tags: ['messages'],
    summary: 'Delete all unfollowed direct messages on Weibo and locally',
    description: 'Calls Weibo direct_messages/public/destroy_all.json and clears local unfollowed threads.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'Account identifier.' },
      },
    },
    response: {
      200: {
        type: 'object',
        required: ['ok'],
        properties: { ok: { type: 'boolean' } },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id' },
    success: { ok: true },
  },
}) satisfies RouteContract;

export const fetchGroupMessagesLiveContract = defineAiRouteContract('fetchGroupMessagesLive', {
  method: 'POST',
  path: '/accounts/:accountId/groups/:groupId/messages/fetch-live',
  schema: {
    tags: ['messages'],
    summary: 'Fetch specific group messages live from Weibo by message ID',
    description: 'Calls Weibo groupchat/query_message.json or batch_query_messages.json for 1 to 50 message IDs.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'Account identifier.' },
        groupId: { ...nonBlankIdentifierSchema, description: 'Group identifier.' },
      },
    },
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['messageIds'],
      properties: {
        messageIds: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: { type: 'string', minLength: 1, maxLength: 32, pattern: '^[0-9]+$' },
        },
      },
    },
    response: {
      200: {
        type: 'object',
        required: ['messages'],
        properties: { messages: { type: 'array', items: openObjectSchema } },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id', groupId: 'group-id' },
    success: {
      messages: [
        {
          messageId: '5000123456789012',
          senderUid: '1234567890',
          senderName: '张三',
          content: '你好',
          messageTime: 1700000000,
          mediaType: 0,
          raw: {},
        },
      ],
    },
  },
}) satisfies RouteContract;

export const fetchDirectMessagesLiveContract = defineAiRouteContract('fetchDirectMessagesLive', {
  method: 'POST',
  path: '/accounts/:accountId/direct-messages/fetch-live',
  schema: {
    tags: ['messages'],
    summary: 'Fetch specific direct messages live from Weibo by message ID',
    description: 'Calls Weibo direct_messages/show_batch.json for 1 to 50 direct message IDs.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'Account identifier.' },
      },
    },
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['messageIds'],
      properties: {
        messageIds: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: { type: 'string', minLength: 1, maxLength: 32, pattern: '^[0-9]+$' },
        },
      },
    },
    response: {
      200: {
        type: 'object',
        required: ['messages'],
        properties: { messages: { type: 'array', items: openObjectSchema } },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id' },
    success: {
      messages: [
        {
          messageId: '5000123456789012',
          senderUid: '1234567890',
          senderName: '张三',
          content: '你好',
          messageTime: 1700000000,
          assets: [],
        },
      ],
    },
  },
}) satisfies RouteContract;

export const resolveShortUrlContract = defineAiRouteContract('resolveShortUrl', {
  method: 'GET',
  path: '/accounts/:accountId/short-url/info',
  schema: {
    tags: ['messages'],
    summary: 'Resolve a t.cn short URL via Weibo',
    description: 'Resolves a t.cn short link using Weibo short_url/info.json.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'Account identifier.' },
      },
    },
    querystring: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: {
          type: 'string',
          minLength: 10,
          maxLength: 120,
          pattern: '^https?://t\\.cn/[A-Za-z0-9]{1,32}/?$',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        required: ['urlShort', 'urlLong', 'title', 'description', 'type', 'result'],
        properties: {
          urlShort: { type: 'string' },
          urlLong: { type: 'string' },
          title: { type: 'string' },
          description: { type: 'string' },
          type: { type: 'integer' },
          result: { type: 'boolean' },
        },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id', url: 'https://t.cn/A6Example' },
    success: {
      urlShort: 'https://t.cn/A6Example',
      urlLong: 'https://weibo.com/detail/5000123456789012',
      title: '微博详情',
      description: '',
      type: 0,
      result: true,
    },
  },
}) satisfies RouteContract;

export const syncWeiboEmojisContract = defineAiRouteContract('syncWeiboEmojis', {
  method: 'POST',
  path: '/accounts/:accountId/emojis/sync',
  schema: {
    tags: ['messages'],
    summary: 'Sync official Weibo emoji phrases and icons',
    description: 'Fetches /webim/emotions.json using the account session and updates the local emoji manifest.',
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: { ...nonBlankIdentifierSchema, description: 'Account identifier.' },
      },
    },
    response: {
      200: {
        type: 'object',
        required: ['ok', 'total', 'added', 'updatedAt', 'emojis'],
        properties: {
          ok: { type: 'boolean' },
          total: { type: 'integer' },
          added: { type: 'integer' },
          updatedAt: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
          emojis: { type: 'object', additionalProperties: { type: 'string' } },
        },
      },
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
  examples: {
    parameters: { accountId: 'account-id' },
    success: { ok: true, total: 120, added: 5, updatedAt: 1700000000, emojis: {} },
  },
}) satisfies RouteContract;

export const getPlatformStatsContract = defineAiRouteContract('getPlatformStats', {
  method: 'GET',
  path: '/analytics/stats',
  schema: {
    tags: ['analytics'],
    summary: 'Aggregate platform stats',
    description:
      "Returns archive totals across the authenticated Token owner's monitored accounts; this operation accepts no filters.",
    querystring: emptyObjectSchema,
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['trackedGroups', 'totalMessages', 'scrapedUsers', 'totalMembers'],
        properties: {
          trackedGroups: { type: 'integer' },
          totalMessages: { type: 'integer' },
          scrapedUsers: { type: 'integer' },
          totalMembers: { type: 'integer' },
        },
      },
    },
  },
  examples: { success: { trackedGroups: 1, totalMessages: 42, scrapedUsers: 10, totalMembers: 12 } },
}) satisfies RouteContract;

export const listUserMessageStatsContract = defineAiRouteContract('listUserMessageStats', {
  method: 'GET',
  path: '/analytics/user-messages',
  schema: {
    tags: ['analytics'],
    summary: 'Per-user message counts',
    description:
      'Counts non-deleted, non-system messages with a known sender UID in every date mode. Returns a ranked sender-count page for the inclusive from/to range, or all archived dates when omitted. Raw message timelines/exports can include system messages and unknown senders; align filters before comparing totals. Use this for questions such as who spoke most last week instead of one timeline query per member.',
    querystring: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: {
        accountId: accountIdSchema,
        groupId: groupIdSchema,
        from: fromDaySchema,
        to: toDaySchema,
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          default: 100,
          description: 'Maximum user-count rows in this page.',
        },
        offset: offsetSchema,
        sort: {
          type: 'string',
          enum: ['count_desc', 'count_asc', 'recent_desc', 'recent_asc', 'name_asc'],
          description: 'Sort order for ranked user message statistics.',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['users', 'nextOffset'],
        properties: {
          users: { type: 'array', items: userMessageStatSchema },
          nextOffset: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
        },
      },
    },
  },
  examples: {
    parameters: parameterExamples('accountId', 'groupId', 'from', 'to', 'limit', 'offset'),
    success: {
      users: [
        { uid: '1234567890', screenName: 'Example user', msgCount: 42, lastMessageTime: 1_751_846_400 },
      ],
      nextOffset: null,
    },
  },
}) satisfies RouteContract;

export const getKeywordStatsContract = defineAiRouteContract('getKeywordStats', {
  method: 'GET',
  path: '/analytics/keyword-stats',
  schema: {
    tags: ['keywords'],
    summary: 'Keyword hit counts over time',
    description:
      'Counts literal, case-sensitive content matches, optionally restricted to inclusive from/to dates. Omitted dates cover the full visible archive. For Boolean expressions or sender filters, use getMessageTimeline instead.',
    querystring: {
      type: 'object',
      additionalProperties: false,
      required: ['keyword'],
      properties: {
        keyword: {
          type: 'string',
          minLength: 1,
          maxLength: 500,
          pattern: NO_CONTROL_CHARACTERS_PATTERN,
          description: 'Non-blank literal keyword to count; this is not a regular expression.',
        },
        period: periodSchema,
        accountId: accountIdSchema,
        groupId: groupIdSchema,
        from: fromDaySchema,
        to: toDaySchema,
      },
    },
    response: { 200: arrayEnvelopeSchema('buckets', timeBucketSchema), 400: apiErrorSchema },
  },
  examples: {
    parameters: parameterExamples('keyword', 'period', 'accountId', 'groupId', 'from', 'to'),
    success: { buckets: [{ label: '2026-07-01', count: 3 }] },
  },
}) satisfies RouteContract;

export const v1Contracts = [
  listAccountsContract,
  listGroupsContract,
  listGroupMembersContract,
  markGroupReadContract,
  markGroupAllReadContract,
  listUsersContract,
  getUserProfileContract,
  getUsersBatchContract,
  searchMessagesContract,
  getMessagesBatchContract,
  getAssetsBatchContract,
  getMessageContextContract,
  getMessageWindowContract,
  findFirstMessageInRangeContract,
  getMessageTimelineContract,
  getPlatformStatsContract,
  listUserMessageStatsContract,
  getKeywordStatsContract,
  sendGroupMessageContract,
  sendGroupImageContract,
  sendGroupVideoContract,
  sendGroupFileContract,
  recallGroupMessageContract,
  sendGroupAttitudeContract,
  sendDirectMessageContract,
  sendDirectMessageImageContract,
  sendDirectMessageFileContract,
  sendDirectMessageVideoContract,
  recallDirectMessageContract,
  deleteDirectMessageContract,
  destroyAllPublicDirectMessagesContract,
  listDirectMessageContactsContract,
  listDirectMessagesContract,
  markDirectMessageReadContract,
  listBilateralFriendsContract,
  lookupWeiboUserContract,
  setConversationPinContract,
  getGroupNotificationSettingContract,
  setGroupNotificationSettingContract,
  checkDirectMessageBlockContract,
  setDirectMessageBlockContract,
  setPublicDirectMessageBlockContract,
  fetchGroupMessagesLiveContract,
  fetchDirectMessagesLiveContract,
  resolveShortUrlContract,
  syncWeiboEmojisContract,
] as const;

export const aiV1Contracts = [
  ...v1Contracts,
  getUnreadMessagesContract,
  ...exportAiContracts,
  ...monitorAiContracts,
  ...collectionAiContracts,
  ...notificationDiagnosticContracts,
  ...imageAiContracts,
  readPostContract,
  messagePartContract,
] as const;
