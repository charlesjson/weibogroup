import { apiErrorSchema, defineAiRouteContract, emptyObjectSchema, nullableIntegerSchema, nullableStringSchema, PG_INTEGER_MAX } from './common.js';
import type { RuleInput } from '../../db/repo/rules.js';
import { INGEST_SOURCES } from '../../notify/ingest-sources.js';

export interface MonitorIdParams { id: string }
export interface MonitorListQuery { platform?: 'telegram' | 'discord'; q?: string; enabled?: '0' | '1'; limit?: number; offset?: number }
export interface MonitorPageQuery { limit?: number; offset?: number }
export type MonitorCreateBody = Omit<RuleInput, 'ownerUserId' | 'createdBy' | 'channelConfigId' | 'targetId' | 'targetIds' | 'template' | 'pushStrategy' | 'sourceSenderNames'> & { destinations: NonNullable<RuleInput['destinations']> };
export type MonitorPatchBody = Partial<Omit<MonitorCreateBody, 'platform'>>;

const id = { type: 'integer', minimum: 1, maximum: PG_INTEGER_MAX } as const;
const text = { type: 'string', minLength: 1, maxLength: 512, pattern: '\\S' } as const;
const list = { type: 'array', maxItems: 100, uniqueItems: true, items: text } as const;
const storedStrings = { type: 'array', items: { type: 'string' } } as const;
const platform = { type: 'string', enum: ['telegram', 'discord'], description: 'Notification platform of the existing targets and rule.' } as const;
const flag = { type: 'integer', enum: [0, 1] } as const;
const strategy = { type: 'object', additionalProperties: false, properties: {
  throttleSec: { type: 'integer', minimum: 0, maximum: 86400 }, maxPerHour: { type: 'integer', minimum: 0, maximum: 10000 },
  silentFrom: { type: 'string', pattern: '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$' },
  silentTo: { type: 'string', pattern: '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$' },
} } as const;
const destinationWrite = { type: 'object', additionalProperties: false, required: ['targetId'], properties: {
  targetId: { ...id, description: 'Owned target ID discovered with listNotificationTargets; never guess a chat ID.' },
  template: { type: 'string', maxLength: 4000 }, pushStrategy: strategy, enabled: { type: 'boolean' },
} } as const;
const writeProperties = {
  name: { type: 'string', maxLength: 200 }, keywords: { ...list, description: 'Literal keywords ORed together; not the Boolean q search syntax. Empty is allowed for sender-only rules.' },
  matchType: { type: 'string', enum: ['contains', 'exact', 'regex'], description: 'Existing case-insensitive matcher: substring, trimmed whole content, or regex (maximum 200 characters per pattern).' },
  sourceAccounts: { ...list, description: 'Owned source account IDs. Empty means all owned accounts.' },
  sourceGroups: { ...list, description: 'Group IDs filtered within the selected source accounts; empty means all their groups. Account and group filters are independent AND conditions.' },
  sourceSenderUids: { ...list, description: 'Stable sender UIDs, ORed together. If keywords are also set, sender and keyword conditions are ANDed.' },
  ingestSources: { type: 'array', minItems: 1, maxItems: INGEST_SOURCES.length, uniqueItems: true, items: { type: 'string', enum: INGEST_SOURCES }, description: 'Defaults to realtime/latest-poll. Selecting backfill sources changes which newly ingested events are eligible; it does not replay already processed history.' },
  enabled: { type: 'boolean' },
  destinations: { type: 'array', minItems: 1, maxItems: 100, items: destinationWrite, description: 'Complete destination list. PATCH replaces this list; preserve existing entries when changing one route. Each destination has independent delivery settings.' },
} as const;
const destination = { type: 'object', additionalProperties: false,
  required: ['id', 'targetId', 'platform', 'channelConfigId', 'targetChat', 'targetEnabled', 'enabled', 'template', 'pushStrategy'],
  properties: { id, targetId: id, platform, channelConfigId: id, targetChat: { type: 'string' }, targetEnabled: flag, enabled: flag,
    template: { type: 'string' }, pushStrategy: { type: 'object', additionalProperties: true } },
} as const;
export const monitorRuleSchema = { type: 'object', additionalProperties: false,
  required: ['id', 'platform', 'name', 'keywords', 'matchType', 'sourceAccounts', 'sourceGroups', 'sourceSenderUids', 'sourceSenderNames', 'ingestSources', 'enabled', 'destinations', 'createdAt', 'updatedAt', 'hitCount'],
  properties: { id, platform, name: { type: 'string' }, keywords: storedStrings, matchType: { type: 'string' }, sourceAccounts: storedStrings, sourceGroups: storedStrings,
    sourceSenderUids: storedStrings, sourceSenderNames: storedStrings, ingestSources: storedStrings, enabled: flag, destinations: { type: 'array', items: destination },
    createdAt: { type: 'integer' }, updatedAt: { type: 'integer' }, hitCount: { type: 'integer', description: 'Stored rule/message/keyword hit rows, not unique message count or successful notification count.' } },
} as const;
const params = { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', pattern: '^[1-9][0-9]{0,9}$', description: 'Rule ID returned by createMonitorRule or listMonitorRules.' } } } as const;
const pageProperties = {
  limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, description: 'Maximum records on this page.' },
  offset: { type: 'integer', minimum: 0, maximum: 10000, default: 0, description: 'Use the returned nextOffset with the same filters; bounded to 10000.' },
} as const;
const pagination = { type: 'object', additionalProperties: false, required: ['nextOffset', 'truncated'], properties: { nextOffset: nullableIntegerSchema, truncated: { type: 'boolean', description: 'More records exist beyond this page. At the offset cap, narrow the filters.' } } } as const;
const ruleEnvelope = { type: 'object', additionalProperties: false, required: ['rule'], properties: { rule: monitorRuleSchema } } as const;
const errors = { 400: apiErrorSchema, 404: apiErrorSchema } as const;
const exampleRule = { id: 1, platform: 'telegram', name: 'Example watch', keywords: ['故障'], matchType: 'contains', sourceAccounts: ['account-id'], sourceGroups: ['group-id'], sourceSenderUids: [], sourceSenderNames: [], ingestSources: ['realtime', 'latest-poll'], enabled: 0, destinations: [{ id: 1, targetId: 1, platform: 'telegram', channelConfigId: 1, targetChat: '-1000000000000', targetEnabled: 1, enabled: 1, template: '', pushStrategy: {} }], createdAt: 1794355200, updatedAt: 1794355200, hitCount: 0 };
const parameterExamples = { id: '1', platform: 'telegram', q: 'Example', enabled: '1', limit: 20, offset: 0 };
const errorExamples = { 404: { description: 'Unknown rule or one belonging to another owner.', example: { code: 'RULE_NOT_FOUND', error: 'Monitor rule not found' } } };
function pageEnvelope(key: string, item: Record<string, unknown>) {
  return { type: 'object', additionalProperties: false, required: [key, 'pagination'], properties: { [key]: { type: 'array', items: item }, pagination } };
}
export const listNotificationTargetsContract = defineAiRouteContract('listNotificationTargets', {
  method: 'GET', path: '/notification-targets', schema: {
    tags: ['monitor'], summary: 'Discover owned notification targets', description: 'Lists existing owned Telegram/Discord targets without Bot credentials. Discover IDs before creating a monitor rule. enabled reflects the target switch; it is not a guarantee of channel health.',
    querystring: { type: 'object', additionalProperties: false, properties: { ...pageProperties, platform, q: { ...text, description: 'Filter target name, username or chat ID.' }, enabled: { type: 'string', enum: ['0', '1'], description: 'Filter target switch: 1 enabled, 0 disabled.' } } },
    response: { 200: pageEnvelope('targets', { type: 'object', additionalProperties: false, required: ['id', 'platform', 'channelConfigId', 'chatId', 'displayName', 'username', 'enabled'], properties: { id, platform, channelConfigId: id, chatId: { type: 'string' }, displayName: { type: 'string' }, username: { type: 'string' }, enabled: flag } }) },
  }, examples: { parameters: parameterExamples, success: { targets: [], pagination: { nextOffset: null, truncated: false } } },
});
export const listMonitorRulesContract = defineAiRouteContract('listMonitorRules', {
  method: 'GET', path: '/monitor-rules', schema: { tags: ['monitor'], summary: 'List owned keyword and sender monitors', description: 'Lists the same rules and destinations used by the management UI. Keywords are ORed, sender UIDs are ORed, and these two sets are ANDed. Read full destinations before editing shared rules.',
    querystring: { type: 'object', additionalProperties: false, properties: { ...pageProperties, platform, q: { ...text, description: 'Filter rule name, keyword list or target chat ID.' }, enabled: { type: 'string', enum: ['0', '1'], description: 'Filter rule switch: 1 enabled, 0 disabled.' } } }, response: { 200: pageEnvelope('rules', monitorRuleSchema) },
  }, examples: { parameters: parameterExamples, success: { rules: [exampleRule], pagination: { nextOffset: null, truncated: false } } },
});
export const getMonitorRuleContract = defineAiRouteContract('getMonitorRule', { method: 'GET', path: '/monitor-rules/:id', schema: {
  tags: ['monitor'], summary: 'Get an owned monitor and all delivery routes', description: 'Returns the current rule, filters, hit-row count and every route. Foreign and unknown IDs return 404. Timestamp fields use epoch seconds.', params, querystring: emptyObjectSchema, response: { 200: ruleEnvelope, 404: apiErrorSchema },
}, examples: { parameters: parameterExamples, success: { rule: exampleRule }, errors: errorExamples } });
export const createMonitorRuleContract = defineAiRouteContract('createMonitorRule', { method: 'POST', path: '/monitor-rules', schema: {
  tags: ['monitor'], summary: 'Create a keyword or sender monitor', 'x-weibogroup-capability': 'monitor', description: 'Creates a rule in the existing background matcher and notification queue. Requires api:write. Set platform and discover owned target IDs. Supply keywords, sender UIDs or both. enabled defaults to true. Enabled rules may send future matching notifications. Existing history is not replayed. No archive messages are changed. Do not blindly retry an uncertain create; query rules first.',
  body: { type: 'object', additionalProperties: false, required: ['platform', 'destinations'], properties: { platform, ...writeProperties } }, querystring: emptyObjectSchema, response: { 201: ruleEnvelope, ...errors },
}, examples: { success: { rule: exampleRule }, errors: errorExamples } });
export const updateMonitorRuleContract = defineAiRouteContract('updateMonitorRule', { method: 'PATCH', path: '/monitor-rules/:id', schema: {
  tags: ['monitor'], summary: 'Update or pause an owned monitor', 'x-weibogroup-capability': 'monitor', description: 'Updates only supplied fields. Requires api:write. enabled=false stops new matches after the existing matcher cache refresh (about 10 seconds); already queued or delivering notifications continue under current backend behavior. Destination lists replace all routes, so fetch the rule first. A shared rule change affects every destination.',
  params, querystring: emptyObjectSchema, body: { type: 'object', additionalProperties: false, minProperties: 1, properties: writeProperties }, response: { 200: ruleEnvelope, ...errors },
}, examples: { parameters: parameterExamples, success: { rule: exampleRule }, errors: errorExamples } });
export const deleteMonitorRuleContract = defineAiRouteContract('deleteMonitorRule', { method: 'DELETE', path: '/monitor-rules/:id', schema: {
  tags: ['monitor'], summary: 'Delete an owned monitor', 'x-weibogroup-capability': 'monitor', 'x-mcp-destructive': true, description: 'Permanently deletes this rule, its destinations and historical hit records using existing backend behavior. Push jobs are retained with rule/destination references cleared; already queued notifications can still deliver. Archived messages are preserved. Prefer enabled=false to retain rule history. Requires api:write; delete only when the user explicitly requests deletion.',
  params, querystring: emptyObjectSchema, response: { 200: { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } }, 404: apiErrorSchema },
}, examples: { parameters: parameterExamples, success: { ok: true }, errors: errorExamples } });
export const listMonitorRuleHitsContract = defineAiRouteContract('listMonitorRuleHits', { method: 'GET', path: '/monitor-rules/:id/hits', schema: {
  tags: ['monitor'], summary: 'List an owned monitor’s stored keyword hits', description: 'Returns existing rule/message/keyword hit records. One message matching two keywords has two rows; hits do not mean notifications were delivered. Message IDs can be passed to getMessagesBatch for original text. History missing from the matcher is not inferred as zero matches.', params,
  querystring: { type: 'object', additionalProperties: false, properties: pageProperties }, response: { 200: pageEnvelope('hits', { type: 'object', additionalProperties: false, required: ['id', 'accountId', 'groupId', 'messageId', 'matchedKeyword', 'messageTime', 'senderUid', 'senderName', 'createdAt'], properties: { id, accountId: text, groupId: text, messageId: text, matchedKeyword: { type: 'string' }, messageTime: nullableIntegerSchema, senderUid: nullableStringSchema, senderName: nullableStringSchema, createdAt: { type: 'integer' } } }), 404: apiErrorSchema },
}, examples: { parameters: parameterExamples, success: { hits: [], pagination: { nextOffset: null, truncated: false } }, errors: errorExamples } });
export const listMonitorRulePushJobsContract = defineAiRouteContract('listMonitorRulePushJobs', { method: 'GET', path: '/monitor-rules/:id/push-jobs', schema: {
  tags: ['monitor'], summary: 'List delivery outcomes for an owned monitor', description: 'Lists recent queued/sending/delivering/sent/failed/dead/cancelled notification jobs for this rule. No jobs does not establish that no messages matched: silent hours and rate limits can suppress a push before job creation. Raw provider errors and credentials are excluded.', params,
  querystring: { type: 'object', additionalProperties: false, properties: pageProperties }, response: { 200: pageEnvelope('jobs', { type: 'object', additionalProperties: false, required: ['id', 'ruleId', 'destinationId', 'platform', 'channelConfigId', 'targetChat', 'status', 'attempts', 'createdAt', 'updatedAt', 'sentAt'], properties: { id, ruleId: nullableIntegerSchema, destinationId: nullableIntegerSchema, platform, channelConfigId: id, targetChat: { type: 'string' }, status: { type: 'string' }, attempts: { type: 'integer' }, createdAt: { type: 'integer' }, updatedAt: { type: 'integer' }, sentAt: nullableIntegerSchema } }), 404: apiErrorSchema },
}, examples: { parameters: parameterExamples, success: { jobs: [], pagination: { nextOffset: null, truncated: false } }, errors: errorExamples } });
export const monitorAiContracts = [listNotificationTargetsContract, listMonitorRulesContract, getMonitorRuleContract, createMonitorRuleContract, updateMonitorRuleContract, deleteMonitorRuleContract, listMonitorRuleHitsContract, listMonitorRulePushJobsContract] as const;
