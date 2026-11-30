import { apiErrorSchema, defineAiRouteContract, emptyObjectSchema, type RouteContract } from './common.js';
import {
  text,
  platform,
  writeProperties,
  monitorRuleSchema,
  params,
  pageProperties,
  ruleEnvelope,
  errors,
  pageEnvelope,
  notificationTargetSchema,
  monitorHitSchema,
  monitorPushJobSchema,
} from './monitor/schemas.js';
import { exampleRule, parameterExamples, errorExamples } from './monitor/examples.js';

export type {
  MonitorIdParams,
  MonitorListQuery,
  MonitorPageQuery,
  MonitorCreateBody,
  MonitorPatchBody,
} from './monitor/types.js';
export { monitorRuleSchema } from './monitor/schemas.js';

export const listNotificationTargetsContract = defineAiRouteContract('listNotificationTargets', {
  method: 'GET',
  path: '/notification-targets',
  schema: {
    tags: ['monitor'],
    summary: 'Discover owned notification targets',
    description:
      'Lists existing owned Telegram/Discord targets without Bot credentials. Discover IDs before creating a monitor rule. enabled reflects the target switch; it is not a guarantee of channel health.',
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...pageProperties,
        platform,
        q: { ...text, description: 'Filter target name, username or chat ID.' },
        enabled: {
          type: 'string',
          enum: ['0', '1'],
          description: 'Filter target switch: 1 enabled, 0 disabled.',
        },
      },
    },
    response: { 200: pageEnvelope('targets', notificationTargetSchema) },
  },
  examples: {
    parameters: parameterExamples,
    success: { targets: [], pagination: { nextOffset: null, truncated: false } },
  },
}) satisfies RouteContract;

export const listMonitorRulesContract = defineAiRouteContract('listMonitorRules', {
  method: 'GET',
  path: '/monitor-rules',
  schema: {
    tags: ['monitor'],
    summary: 'List owned keyword and sender monitors',
    description:
      'Lists the same rules and destinations used by the management UI. Keywords are ORed, sender UIDs are ORed, and these two sets are ANDed. Read full destinations before editing shared rules.',
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...pageProperties,
        platform,
        q: { ...text, description: 'Filter rule name, keyword list or target chat ID.' },
        enabled: {
          type: 'string',
          enum: ['0', '1'],
          description: 'Filter rule switch: 1 enabled, 0 disabled.',
        },
      },
    },
    response: { 200: pageEnvelope('rules', monitorRuleSchema) },
  },
  examples: {
    parameters: parameterExamples,
    success: { rules: [exampleRule], pagination: { nextOffset: null, truncated: false } },
  },
}) satisfies RouteContract;

export const getMonitorRuleContract = defineAiRouteContract('getMonitorRule', {
  method: 'GET',
  path: '/monitor-rules/:id',
  schema: {
    tags: ['monitor'],
    summary: 'Get an owned monitor and all delivery routes',
    description:
      'Returns the current rule, filters, hit-row count and every route. Foreign and unknown IDs return 404. Timestamp fields use epoch seconds.',
    params,
    querystring: emptyObjectSchema,
    response: { 200: ruleEnvelope, 404: apiErrorSchema },
  },
  examples: { parameters: parameterExamples, success: { rule: exampleRule }, errors: errorExamples },
}) satisfies RouteContract;

export const createMonitorRuleContract = defineAiRouteContract('createMonitorRule', {
  method: 'POST',
  path: '/monitor-rules',
  schema: {
    tags: ['monitor'],
    summary: 'Create a keyword or sender monitor',
    'x-weibogroup-capability': 'monitor',
    description:
      'Creates a rule in the existing background matcher and notification queue. Requires api:write. Set platform and discover owned target IDs. Supply keywords, sender UIDs or both. enabled defaults to true. Enabled rules may send future matching notifications. Existing history is not replayed. No archive messages are changed. Do not blindly retry an uncertain create; query rules first.',
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['platform', 'destinations'],
      properties: { platform, ...writeProperties },
    },
    querystring: emptyObjectSchema,
    response: { 201: ruleEnvelope, ...errors },
  },
  examples: { success: { rule: exampleRule }, errors: errorExamples },
}) satisfies RouteContract;

export const updateMonitorRuleContract = defineAiRouteContract('updateMonitorRule', {
  method: 'PATCH',
  path: '/monitor-rules/:id',
  schema: {
    tags: ['monitor'],
    summary: 'Update or pause an owned monitor',
    'x-weibogroup-capability': 'monitor',
    description:
      'Updates only supplied fields. Requires api:write. enabled=false stops new matches after the existing matcher cache refresh (about 10 seconds); already queued or delivering notifications continue under current backend behavior. Destination lists replace all routes, so fetch the rule first. A shared rule change affects every destination.',
    params,
    querystring: emptyObjectSchema,
    body: { type: 'object', additionalProperties: false, minProperties: 1, properties: writeProperties },
    response: { 200: ruleEnvelope, ...errors },
  },
  examples: { parameters: parameterExamples, success: { rule: exampleRule }, errors: errorExamples },
}) satisfies RouteContract;

export const deleteMonitorRuleContract = defineAiRouteContract('deleteMonitorRule', {
  method: 'DELETE',
  path: '/monitor-rules/:id',
  schema: {
    tags: ['monitor'],
    summary: 'Delete an owned monitor',
    'x-weibogroup-capability': 'monitor',
    'x-mcp-destructive': true,
    description:
      'Permanently deletes this rule, its destinations and historical hit records using existing backend behavior. Push jobs are retained with rule/destination references cleared; already queued notifications can still deliver. Archived messages are preserved. Prefer enabled=false to retain rule history. Requires api:write; delete only when the user explicitly requests deletion.',
    params,
    querystring: emptyObjectSchema,
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: { ok: { type: 'boolean' } },
      },
      404: apiErrorSchema,
    },
  },
  examples: { parameters: parameterExamples, success: { ok: true }, errors: errorExamples },
}) satisfies RouteContract;

export const listMonitorRuleHitsContract = defineAiRouteContract('listMonitorRuleHits', {
  method: 'GET',
  path: '/monitor-rules/:id/hits',
  schema: {
    tags: ['monitor'],
    summary: 'List an owned monitor’s stored keyword hits',
    description:
      'Returns existing rule/message/keyword hit records. One message matching two keywords has two rows; hits do not mean notifications were delivered. Message IDs can be passed to getMessagesBatch for original text. History missing from the matcher is not inferred as zero matches.',
    params,
    querystring: { type: 'object', additionalProperties: false, properties: pageProperties },
    response: { 200: pageEnvelope('hits', monitorHitSchema), 404: apiErrorSchema },
  },
  examples: {
    parameters: parameterExamples,
    success: { hits: [], pagination: { nextOffset: null, truncated: false } },
    errors: errorExamples,
  },
}) satisfies RouteContract;

export const listMonitorRulePushJobsContract = defineAiRouteContract('listMonitorRulePushJobs', {
  method: 'GET',
  path: '/monitor-rules/:id/push-jobs',
  schema: {
    tags: ['monitor'],
    summary: 'List delivery outcomes for an owned monitor',
    description:
      'Lists recent queued/sending/delivering/sent/failed/dead/cancelled notification jobs for this rule. No jobs does not establish that no messages matched: silent hours and rate limits can suppress a push before job creation. Raw provider errors and credentials are excluded.',
    params,
    querystring: { type: 'object', additionalProperties: false, properties: pageProperties },
    response: { 200: pageEnvelope('jobs', monitorPushJobSchema), 404: apiErrorSchema },
  },
  examples: {
    parameters: parameterExamples,
    success: { jobs: [], pagination: { nextOffset: null, truncated: false } },
    errors: errorExamples,
  },
}) satisfies RouteContract;

export const monitorAiContracts = [
  listNotificationTargetsContract,
  listMonitorRulesContract,
  getMonitorRuleContract,
  createMonitorRuleContract,
  updateMonitorRuleContract,
  deleteMonitorRuleContract,
  listMonitorRuleHitsContract,
  listMonitorRulePushJobsContract,
] as const;
