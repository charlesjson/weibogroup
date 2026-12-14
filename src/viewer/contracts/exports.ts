import {
  defineAiRouteContract,
  apiErrorSchema,
  emptyObjectSchema,
  nullableIntegerSchema,
  nullableStringSchema,
  type RouteContract,
} from './common.js';
import { exportMessagesContract, exportUserMessagesContract } from './admin.js';

export interface ExportJobParams {
  id: string;
}

const jobIdSchema = {
  type: 'string',
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
  description: 'Opaque export job ID returned by a create/list export operation.',
} as const;
const params = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: { id: jobIdSchema },
} as const;
const resourceId = {
  type: 'string',
  minLength: 1,
  maxLength: 512,
  pattern: '^[^\\u0000-\\u0020\\u007F]+$',
} as const;
export const exportJobSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'kind',
    'accountId',
    'groupId',
    'format',
    'status',
    'createdAt',
    'finishedAt',
    'expiresAt',
    'filename',
    'contentType',
    'size',
    'errorCode',
  ],
  properties: {
    id: jobIdSchema,
    kind: { type: 'string', enum: ['messages', 'user'] },
    accountId: { type: 'string' },
    groupId: { type: 'string' },
    format: {
      type: 'string',
      enum: ['csv', 'xlsx', 'json', 'pdf', 'zip'],
      description: 'Includes legacy PDF artifacts; new user exports support ZIP only.',
    },
    status: { type: 'string', enum: ['queued', 'running', 'ready', 'failed', 'canceled'] },
    createdAt: { type: 'integer', description: 'Unix epoch milliseconds.' },
    startedAt: {
      ...nullableIntegerSchema,
      description: 'Unix epoch milliseconds when execution began.',
    },
    finishedAt: {
      ...nullableIntegerSchema,
      description: 'Unix epoch milliseconds, or null before completion.',
    },
    expiresAt: {
      ...nullableIntegerSchema,
      description: 'Unix epoch milliseconds, or null before completion.',
    },
    filename: nullableStringSchema,
    contentType: nullableStringSchema,
    size: nullableIntegerSchema,
    errorCode: nullableStringSchema,
    errorMessage: nullableStringSchema,
    progress: {
      type: 'object',
      additionalProperties: false,
      required: ['stage', 'processed', 'updatedAt'],
      properties: {
        stage: {
          type: 'string',
          enum: ['queued', 'querying', 'fetching_assets', 'formatting', 'packaging', 'finalizing'],
        },
        processed: { type: 'integer', minimum: 0 },
        total: { type: 'integer', minimum: 0 },
        assetsDone: { type: 'integer', minimum: 0 },
        assetsTotal: { type: 'integer', minimum: 0 },
        bytesWritten: { type: 'integer', minimum: 0 },
        percent: { type: 'integer', minimum: 0, maximum: 100 },
        updatedAt: { type: 'integer' },
      },
    },
    params: {
      type: 'object',
      additionalProperties: false,
      properties: {
        from: { type: 'string' },
        to: { type: 'string' },
        senderUid: { type: 'string' },
        keyword: { type: 'string' },
        order: { type: 'string' },
        limit: { type: 'integer', minimum: 1 },
        locale: { type: 'string' },
        groupName: { type: 'string' },
      },
    },
    result: {
      type: 'object',
      additionalProperties: false,
      required: ['messageCount', 'truncated'],
      description:
        'Coverage of the generated artifact. Absent on legacy jobs; do not infer complete coverage from missing metadata.',
      properties: {
        messageCount: { type: 'integer', minimum: 0 },
        truncated: { type: 'boolean' },
        rowLimit: { type: 'integer', minimum: 1 },
        assetCount: { type: 'integer', minimum: 0 },
        failedAssetCount: { type: 'integer', minimum: 0 },
      },
    },
  },
} as const;
const jobEnvelope = {
  type: 'object',
  additionalProperties: false,
  required: ['job'],
  properties: { job: exportJobSchema },
} as const;
const example: {
  id: string;
  kind: string;
  accountId: string;
  groupId: string;
  format: string;
  status: string;
  createdAt: number;
  finishedAt: null;
  expiresAt: null;
  filename: null;
  contentType: null;
  size: null;
  errorCode: null;
} = {
  id: '12345678-1234-1234-1234-123456789abc',
  kind: 'messages',
  accountId: 'account-id',
  groupId: 'group-id',
  format: 'csv',
  status: 'queued',
  createdAt: 1783166400000,
  finishedAt: null,
  expiresAt: null,
  filename: null,
  contentType: null,
  size: null,
  errorCode: null,
};
const queueErrors = {
  404: {
    description: 'The requested account/group is unknown or belongs to another user.',
    example: { code: 'GROUP_NOT_FOUND', error: 'Group not found' },
  },
  429: {
    description: 'The existing shared export queue or owner quota is full.',
    example: { code: 'EXPORT_QUEUE_FULL', error: 'Export queue is full' },
  },
} as const;
const jobErrors = {
  404: {
    description: 'The job is unknown, expired, or owned by another user.',
    example: { code: 'EXPORT_NOT_FOUND', error: 'Export not found or expired' },
  },
} as const;

export const createMessageExportContract = defineAiRouteContract('createMessageExport', {
  method: 'POST',
  path: '/exports/messages',
  schema: {
    tags: ['exports'],
    summary: 'Create an archive message export',
    'x-weibogroup-capability': 'export',
    description:
      'Reuse the background export queue to generate CSV, XLSX or JSON from an owned account/group and optional senderUid/dates/keywords. Requires api:write. Returns immediately; poll getExportJob until ready or failed, then download the artifact. This creates a file and never sends or changes archived messages. Check result.truncated before claiming full coverage.',
    body: {
      ...exportMessagesContract.schema.querystring,
      properties: {
        ...exportMessagesContract.schema.querystring.properties,
        accountId: { ...resourceId, description: 'Owned account ID returned by group/account discovery.' },
        groupId: { ...resourceId, description: 'Group ID paired with accountId in discovery results.' },
        senderUid: {
          ...resourceId,
          description: 'Optional sender UID returned by member/message discovery.',
        },
        keyword: {
          ...exportMessagesContract.schema.querystring.properties.keyword,
          description:
            'Literal content keywords separated by commas, Chinese commas, semicolons or newlines; matches any keyword. This is not the Boolean q syntax of searchMessages.',
        },
      },
    },
    querystring: emptyObjectSchema,
    response: { 202: jobEnvelope, 400: apiErrorSchema, 404: apiErrorSchema, 429: apiErrorSchema },
  },
  examples: { success: { job: example }, errors: queueErrors },
}) satisfies RouteContract;
export const createUserExportContract = defineAiRouteContract('createUserExport', {
  method: 'POST',
  path: '/exports/user',
  schema: {
    tags: ['exports'],
    summary: 'Create a sender Markdown/images ZIP export',
    'x-weibogroup-capability': 'export',
    description:
      "Generate a sender Markdown/images ZIP through the existing owner-scoped background renderer. This personal-reading export uses the admin renderer's rules to omit recognized system/platform notices; use CSV/XLSX/JSON message export for raw message-kind records. Requires api:write. Use discovered accountId/groupId/senderUid and dates. Poll getExportJob, then download; inspect truncated and failedAssetCount. It never sends messages or changes the archive.",
    body: {
      ...exportUserMessagesContract.schema.querystring,
      properties: {
        ...exportUserMessagesContract.schema.querystring.properties,
        accountId: resourceId,
        groupId: resourceId,
        senderUid: resourceId,
      },
    },
    querystring: emptyObjectSchema,
    response: { 202: jobEnvelope, 400: apiErrorSchema, 404: apiErrorSchema, 429: apiErrorSchema },
  },
  examples: { success: { job: { ...example, kind: 'user', format: 'zip' } }, errors: queueErrors },
}) satisfies RouteContract;
export const listExportJobsContract = defineAiRouteContract('listExportJobs', {
  method: 'GET',
  path: '/exports',
  schema: {
    tags: ['exports'],
    summary: 'List owned export jobs',
    description:
      "Lists the signed-in Token owner's unexpired jobs from the shared admin/API export queue. A user can see their UI-created and API-created jobs here; never retry an uncertain create blindly.",
    querystring: emptyObjectSchema,
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['jobs'],
        properties: { jobs: { type: 'array', items: exportJobSchema } },
      },
    },
  },
  examples: { success: { jobs: [example] } },
}) satisfies RouteContract;
export const getExportJobContract = defineAiRouteContract('getExportJob', {
  method: 'GET',
  path: '/exports/:id',
  schema: {
    tags: ['exports'],
    summary: 'Get owned export status and file metadata',
    description:
      'Poll a returned job ID until ready or failed, with a short delay between requests. ready includes filename, contentType, size and coverage metadata. finishedAt/expiresAt use milliseconds. Foreign, unknown and expired jobs return 404.',
    params,
    querystring: emptyObjectSchema,
    response: { 200: jobEnvelope, 404: apiErrorSchema },
  },
  examples: { parameters: { id: example.id }, success: { job: example }, errors: jobErrors },
}) satisfies RouteContract;
export const downloadExportFileContract = defineAiRouteContract('downloadExportFile', {
  method: 'GET',
  path: '/exports/:id/download',
  schema: {
    tags: ['exports'],
    summary: 'Download an owned ready export file',
    'x-mcp-enabled': false,
    description:
      'Binary stream authenticated with the same Bearer Token (api:read). File must be ready and unexpired. Not a JSON MCP tool; Harness uses its streaming attachment download tool. Never put the business Token in a URL.',
    params,
    querystring: emptyObjectSchema,
    response: { 200: { type: 'string', format: 'binary' }, 404: apiErrorSchema, 409: apiErrorSchema },
  },
  examples: {
    parameters: { id: example.id },
    errors: {
      ...jobErrors,
      409: {
        description: 'The job exists but has no ready file.',
        example: { code: 'EXPORT_NOT_READY', error: 'The export file is not ready' },
      },
    },
  },
}) satisfies RouteContract;
export const exportAiContracts = [
  createMessageExportContract,
  createUserExportContract,
  listExportJobsContract,
  getExportJobContract,
  downloadExportFileContract,
] as const;
