import {
  pgTable,
  uuid,
  text,
  smallint,
  integer,
  bigint,
  jsonb,
  primaryKey,
  index,
  unique,
  uniqueIndex,
  serial,
  bigserial,
  timestamp,
  boolean,
  customType,
  foreignKey,
  vector,
  check,
  type AnyPgColumn,
  type AnyPgTable,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { messageIdOrderExpr } from './message-order.js';
import { senderBigrams } from './text-search.js';
import { legacyQuoteVisibleTextSql } from './quote-index.js';
import type { ApiTokenScope } from '../api-token.js';
import type { LlmJobParams, LlmModelConfig, LlmProvider } from '../llm/config.js';
import type { LlmTransportProtocol } from '../llm/protocol.js';
import type { SupportedLocale } from '../i18n/locale.js';
import { WEIBO_AUDIO_FID_MARKER } from '../types.js';

// PostgreSQL B-tree entries cannot contain arbitrarily long text values. The
// lookup indexes use this bounded prefix and query code keeps the original
// exact/prefix predicate as the correctness filter.
export const MESSAGE_TEXT_INDEX_PREFIX_LENGTH = 256 satisfies number;
export const UNLINKED_QUOTE_TRUNCATED_PREFIX_LENGTH = 6 satisfies number;

// Field names are camelCase and map to the existing snake_case columns, so
// `db.select()` results keep the camelCase keys the API/frontend already read.
// Integer flags (enabled/tracked/verified/isSystem) stay plain numbers (0/1) —
// NOT { mode: 'boolean' } — to preserve the exact return shapes consumers expect.

const pgBytea = <TName extends string>(
  dbName: TName,
): ReturnType<ReturnType<typeof customType<{ data: Buffer; driverData: Buffer }>>> =>
  customType<{ data: Buffer; driverData: Buffer }>({
    dataType() {
      return 'bytea';
    },
  })(dbName);

export const appUsers = pgTable(
  'app_users',
  {
    id: text('id').primaryKey(),
    username: text('username').notNull().unique(),
    passwordHash: text('password_hash'),
    role: text('role').notNull().default('user'),
    status: text('status').notNull().default('pending'),
    lastLoginAt: integer('last_login_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_app_users_status_created').on(t.status, t.createdAt),
    check('app_users_username_format_check', sql`${t.username} ~ '^[a-z0-9][a-z0-9_.-]{2,31}$'`),
    check('app_users_role_check', sql`${t.role} in ('admin', 'user')`),
    check('app_users_status_check', sql`${t.status} in ('pending', 'active', 'disabled')`),
    check('app_users_active_password_check', sql`${t.status} = 'pending' or ${t.passwordHash} is not null`),
  ],
) satisfies AnyPgTable;

export const externalIdentities = pgTable(
  'external_identities',
  {
    issuer: text('issuer').notNull(),
    subject: text('subject').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => appUsers.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.issuer, t.subject] }), index('idx_external_identities_user').on(t.userId)],
) satisfies AnyPgTable;

export interface LlmProviderProfileRecord {
  baseUrl: string;
  model: string;
  protocol: LlmTransportProtocol;
  apiKey?: string;
}

export type LlmProviderProfilesJson = Partial<Record<LlmProvider, LlmProviderProfileRecord>> &
  Record<string, LlmProviderProfileRecord | undefined>;

export const llmSavedProfiles = pgTable(
  'llm_saved_profiles',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    provider: text('provider').notNull(),
    templateId: text('template_id'),
    enabled: integer('enabled').notNull().default(1),
    protocol: text('protocol').notNull(),
    baseUrl: text('base_url').notNull(),
    model: text('model').notNull(),
    modelsJson: jsonb('models_json').$type<LlmModelConfig[]>().notNull().default([]),
    apiKey: text('api_key').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_llm_saved_profiles_updated').on(t.updatedAt, t.id),
    check('llm_saved_profiles_provider_check', sql`length(btrim(${t.provider})) > 0`),
    check('llm_saved_profiles_enabled_check', sql`${t.enabled} in (0, 1)`),
    check(
      'llm_saved_profiles_protocol_check',
      sql`${t.protocol} in ('chat-completions', 'responses', 'anthropic-messages')`,
    ),
  ],
) satisfies AnyPgTable;

export const llmSettings = pgTable(
  'llm_settings',
  {
    id: integer('id').primaryKey(),
    enabled: integer('enabled').notNull().default(0),
    provider: text('provider').notNull().default('openai'),
    profilesJson: jsonb('profiles_json').$type<LlmProviderProfilesJson>().notNull().default({}),
    activeProfileId: text('active_profile_id'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    check('llm_settings_singleton_check', sql`${t.id} = 1`),
    check('llm_settings_enabled_check', sql`${t.enabled} in (0, 1)`),
    check('llm_settings_provider_check', sql`length(btrim(${t.provider})) > 0`),
    foreignKey({
      columns: [t.activeProfileId],
      foreignColumns: [llmSavedProfiles.id],
      name: 'llm_settings_active_profile_fk',
    }).onDelete('set null'),
  ],
) satisfies AnyPgTable;

export const aiPromptProfiles = pgTable(
  'ai_prompt_profiles',
  {
    id: text('id').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    name: text('name').notNull(),
    promptOverlay: text('prompt_overlay').notNull(),
    version: integer('version').notNull().default(1),
    isDefault: integer('is_default').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('uq_ai_prompt_profiles_owner_name_ci').on(t.ownerUserId, sql`lower(${t.name})`),
    uniqueIndex('uq_ai_prompt_profiles_owner_default')
      .on(t.ownerUserId)
      .where(sql`${t.isDefault} = 1`),
    check('ai_prompt_profiles_name_check', sql`length(trim(${t.name})) between 1 and 80`),
    check('ai_prompt_profiles_overlay_check', sql`length(${t.promptOverlay}) <= 2000`),
    check('ai_prompt_profiles_version_check', sql`${t.version} >= 1`),
    check('ai_prompt_profiles_default_check', sql`${t.isDefault} in (0, 1)`),
    foreignKey({
      columns: [t.ownerUserId],
      foreignColumns: [appUsers.id],
      name: 'ai_prompt_profiles_owner_fk',
    }).onDelete('cascade'),
  ],
) satisfies AnyPgTable;

export const aiAnalysisJobs = pgTable(
  'ai_analysis_jobs',
  {
    id: text('id').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    fromDate: text('from_date').notNull(),
    toDate: text('to_date').notNull(),
    kind: text('kind').notNull(),
    question: text('question'),
    /** Optional user-supplied focus/format instruction for a summary job. */
    summaryPrompt: text('summary_prompt'),
    unreadSnapshot: jsonb('unread_snapshot').$type<{ ids: string[]; total: number }>(),
    promptTemplateId: text('prompt_template_id').notNull(),
    promptTemplateVersion: integer('prompt_template_version').notNull(),
    promptProfileId: text('prompt_profile_id'),
    promptProfileVersion: integer('prompt_profile_version'),
    promptProfileName: text('prompt_profile_name'),
    /** IANA zone used to resolve this job's persisted calendar-day range. */
    timeZone: text('time_zone'),
    /** Whether this job may expose the write-capable Weibo send tool. */
    allowSend: integer('allow_send').notNull().default(1),
    status: text('status').notNull().default('queued'),
    /** Lease token held by the process currently running this job. */
    claimToken: text('claim_token'),
    /** Number of provider executions claimed across all worker processes. */
    runAttempts: integer('run_attempts').notNull().default(0),
    /** Persisted before external sends, so recovery never replays an uncertain write. */
    writeStartedAt: integer('write_started_at'),
    /** Stable identity of a scheduled invocation, including after completion. */
    scheduleRunId: text('schedule_run_id').references((): AnyPgColumn => aiSummaryScheduleRuns.id, {
      onDelete: 'set null',
    }),
    messageCount: integer('message_count').notNull(),
    sampledMessageCount: integer('sampled_message_count').notNull(),
    processedChunks: integer('processed_chunks').notNull().default(0),
    totalChunks: integer('total_chunks').notNull().default(0),
    usedMessageCount: integer('used_message_count').notNull().default(0),
    truncated: integer('truncated').notNull().default(0),
    profileId: text('profile_id'),
    model: text('model'),
    reasoningEffort: text('reasoning_effort'),
    reasoningContent: text('reasoning_content'),
    paramsJson: jsonb('params_json').$type<LlmJobParams>(),
    /** Wall-clock milliseconds spent in the provider's reasoning phase, when observed. */
    thinkingDurationMs: integer('thinking_duration_ms'),
    content: text('content'),
    errorCode: text('error_code'),
    error: text('error'),
    createdAt: integer('created_at').notNull(),
    startedAt: integer('started_at'),
    finishedAt: integer('finished_at'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_ai_analysis_jobs_owner_updated').on(t.ownerUserId, t.updatedAt),
    index('idx_ai_analysis_jobs_owner_created').on(t.ownerUserId, sql`${t.createdAt} DESC`),
    index('idx_ai_analysis_jobs_status_created').on(t.status, t.createdAt),
    unique('uq_ai_analysis_jobs_owner_schedule_run').on(t.ownerUserId, t.scheduleRunId),
    unique('uq_ai_analysis_jobs_owner_id').on(t.id, t.ownerUserId),
    check('ai_analysis_jobs_kind_check', sql`${t.kind} in ('summary', 'ask')`),
    check('ai_analysis_jobs_status_check', sql`${t.status} in ('queued', 'running', 'succeeded', 'failed')`),
    check('ai_analysis_jobs_truncated_check', sql`${t.truncated} in (0, 1)`),
    check('ai_analysis_jobs_allow_send_check', sql`${t.allowSend} in (0, 1)`),
    check('ai_analysis_jobs_run_attempts_check', sql`${t.runAttempts} >= 0`),
    foreignKey({
      columns: [t.ownerUserId],
      foreignColumns: [appUsers.id],
      name: 'ai_analysis_jobs_owner_fk',
    }),
    check(
      'ai_analysis_jobs_prompt_template_version_check',
      sql`${t.promptTemplateVersion} is null or ${t.promptTemplateVersion} >= 1`,
    ),
    check(
      'ai_analysis_jobs_prompt_profile_version_check',
      sql`${t.promptProfileVersion} is null or ${t.promptProfileVersion} >= 1`,
    ),
    foreignKey({
      columns: [t.accountId, t.groupId],
      foreignColumns: [groups.accountId, groups.groupId],
      name: 'ai_analysis_jobs_group_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

export const aiSummarySchedules = pgTable(
  'ai_summary_schedules',
  {
    id: text('id').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    enabled: integer('enabled').notNull().default(1),
    timeZone: text('time_zone').notNull(),
    scheduledTime: text('scheduled_time').notNull().default('00:10'),
    prompt: text('prompt'),
    promptProfileId: text('prompt_profile_id'),
    /** Local calendar day on which the next daily trigger should run. */
    nextRunDate: text('next_run_date').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_ai_summary_schedules_owner_updated').on(t.ownerUserId, t.updatedAt, t.id),
    index('idx_ai_summary_schedules_due').on(t.enabled, t.nextRunDate),
    check('ai_summary_schedules_enabled_check', sql`${t.enabled} in (0, 1)`),
    check('ai_summary_schedules_time_check', sql`${t.scheduledTime} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`),
    foreignKey({
      columns: [t.ownerUserId],
      foreignColumns: [appUsers.id],
      name: 'ai_summary_schedules_owner_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.promptProfileId],
      foreignColumns: [aiPromptProfiles.id],
      name: 'ai_summary_schedules_prompt_profile_fk',
    }).onDelete('set null'),
    foreignKey({
      columns: [t.accountId, t.groupId],
      foreignColumns: [groups.accountId, groups.groupId],
      name: 'ai_summary_schedules_group_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

export const aiSummaryScheduleRuns = pgTable(
  'ai_summary_schedule_runs',
  {
    id: text('id').primaryKey(),
    scheduleId: text('schedule_id').notNull(),
    /** Local calendar date on which this schedule was due to run. */
    runDate: text('run_date').notNull(),
    /** Complete local calendar day summarized by this run. */
    summaryDate: text('summary_date').notNull(),
    status: text('status').notNull().default('pending'),
    jobId: text('job_id'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: integer('next_attempt_at').notNull().default(0),
    error: text('error'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    unique('uq_ai_summary_schedule_runs_schedule_date').on(t.scheduleId, t.runDate),
    index('idx_ai_summary_schedule_runs_runnable').on(t.status, t.nextAttemptAt, t.createdAt),
    index('idx_ai_summary_schedule_runs_schedule_date').on(t.scheduleId, t.runDate),
    check(
      'ai_summary_schedule_runs_status_check',
      sql`${t.status} in ('pending', 'running', 'submitted', 'skipped', 'cancelled')`,
    ),
    foreignKey({
      columns: [t.scheduleId],
      foreignColumns: [aiSummarySchedules.id],
      name: 'ai_summary_schedule_runs_schedule_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.jobId],
      foreignColumns: [aiAnalysisJobs.id],
      name: 'ai_summary_schedule_runs_job_fk',
    }).onDelete('set null'),
  ],
) satisfies AnyPgTable;

/** Telegram chat -> default Weibo group used by /ask and /daily. */
export const telegramAiScopes = pgTable(
  'telegram_ai_scopes',
  {
    id: serial('id').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    channelConfigId: integer('channel_config_id').notNull(),
    telegramChatId: text('telegram_chat_id').notNull(),
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    promptProfileId: text('prompt_profile_id'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    unique('uq_telegram_ai_scopes_chat').on(t.channelConfigId, t.telegramChatId),
    index('idx_telegram_ai_scopes_owner').on(t.ownerUserId, t.channelConfigId),
    foreignKey({
      columns: [t.ownerUserId],
      foreignColumns: [appUsers.id],
      name: 'telegram_ai_scopes_owner_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.promptProfileId],
      foreignColumns: [aiPromptProfiles.id],
      name: 'telegram_ai_scopes_prompt_profile_fk',
    }).onDelete('set null'),
    foreignKey({
      columns: [t.accountId, t.groupId],
      foreignColumns: [groups.accountId, groups.groupId],
      name: 'telegram_ai_scopes_group_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

/** Durable outbox for AI answers and summaries delivered to chat platforms. */
export const aiJobPublications = pgTable(
  'ai_job_publications',
  {
    id: serial('id').primaryKey(),
    jobId: text('job_id').notNull(),
    ownerUserId: text('owner_user_id').notNull(),
    platform: text('platform').notNull(),
    channelConfigId: integer('channel_config_id').notNull(),
    targetChat: text('target_chat').notNull(),
    replyToMessageId: text('reply_to_message_id'),
    status: text('status').notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    /** First chunk that has not yet been acknowledged by Telegram. */
    nextChunkIndex: integer('next_chunk_index').notNull().default(0),
    claimToken: text('claim_token'),
    claimedAt: integer('claimed_at'),
    nextRetryAt: integer('next_retry_at'),
    lastError: text('last_error'),
    sentAt: integer('sent_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    unique('uq_ai_job_publications_destination').on(t.jobId, t.platform, t.channelConfigId, t.targetChat),
    index('idx_ai_job_publications_claim').on(t.platform, t.status, t.nextRetryAt, t.createdAt),
    index('idx_ai_job_publications_owner').on(t.ownerUserId, t.createdAt),
    check('ai_job_publications_platform_check', sql`${t.platform} in ('telegram')`),
    check(
      'ai_job_publications_status_check',
      sql`${t.status} in ('queued', 'sending', 'delivering', 'sent', 'failed', 'dead')`,
    ),
    check('ai_job_publications_next_chunk_check', sql`${t.nextChunkIndex} >= 0`),
    foreignKey({
      columns: [t.jobId, t.ownerUserId],
      foreignColumns: [aiAnalysisJobs.id, aiAnalysisJobs.ownerUserId],
      name: 'ai_job_publications_job_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.ownerUserId],
      foreignColumns: [appUsers.id],
      name: 'ai_job_publications_owner_fk',
    }).onDelete('cascade'),
  ],
) satisfies AnyPgTable;

export const userSessions = pgTable(
  'user_sessions',
  {
    id: serial('id').primaryKey(),
    userId: text('user_id').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: integer('expires_at').notNull(),
    lastSeenAt: integer('last_seen_at').notNull(),
    revokedAt: integer('revoked_at'),
    userAgent: text('user_agent'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('idx_user_sessions_user_active').on(t.userId, t.revokedAt, t.expiresAt),
    foreignKey({
      columns: [t.userId],
      foreignColumns: [appUsers.id],
      name: 'user_sessions_user_fk',
    }).onDelete('cascade'),
  ],
) satisfies AnyPgTable;

export const securityAuditEvents = pgTable(
  'security_audit_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    actorUserId: text('actor_user_id'),
    targetUserId: text('target_user_id'),
    action: text('action').notNull(),
    outcome: text('outcome').notNull().default('success'),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    detailJson: jsonb('detail_json').notNull().default({}),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('idx_security_audit_created').on(t.createdAt, t.id),
    index('idx_security_audit_actor_created').on(t.actorUserId, t.createdAt),
    index('idx_security_audit_target_created').on(t.targetUserId, t.createdAt),
    index('idx_security_audit_action_created').on(t.action, t.createdAt),
    check('security_audit_outcome_check', sql`${t.outcome} in ('success', 'failure')`),
    foreignKey({
      columns: [t.actorUserId],
      foreignColumns: [appUsers.id],
      name: 'security_audit_actor_user_fk',
    }).onDelete('set null'),
    foreignKey({
      columns: [t.targetUserId],
      foreignColumns: [appUsers.id],
      name: 'security_audit_target_user_fk',
    }).onDelete('set null'),
  ],
) satisfies AnyPgTable;

export const apiTokens = pgTable(
  'api_tokens',
  {
    id: serial('id').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    prefix: text('prefix').notNull(),
    scopes: jsonb('scopes').$type<ApiTokenScope[]>().notNull(),
    expiresAt: integer('expires_at'),
    lastUsedAt: integer('last_used_at'),
    revokedAt: integer('revoked_at'),
    requestCount: integer('request_count').notNull().default(0),
    errorCount: integer('error_count').notNull().default(0),
    totalDurationMs: bigint('total_duration_ms', { mode: 'number' }).notNull().default(0),
    lastStatusCode: integer('last_status_code'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('idx_api_tokens_owner_created').on(t.ownerUserId, t.createdAt),
    index('idx_api_tokens_created').on(t.createdAt),
    index('idx_api_tokens_active').on(t.revokedAt, t.expiresAt),
    foreignKey({
      columns: [t.ownerUserId],
      foreignColumns: [appUsers.id],
      name: 'api_tokens_owner_user_fk',
    }),
  ],
) satisfies AnyPgTable;

export const apiTokenAuditLogs = pgTable(
  'api_token_audit_logs',
  {
    id: serial('id').primaryKey(),
    tokenId: integer('token_id').notNull(),
    requestId: text('request_id').notNull(),
    method: text('method').notNull(),
    route: text('route').notNull(),
    operationId: text('operation_id'),
    accountId: text('account_id'),
    groupId: text('group_id'),
    statusCode: integer('status_code').notNull(),
    durationMs: integer('duration_ms').notNull(),
    errorCode: text('error_code'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('idx_api_token_audit_token_created').on(t.tokenId, t.createdAt, t.id),
    index('idx_api_token_audit_token_status_created').on(t.tokenId, t.statusCode, t.createdAt),
    foreignKey({
      columns: [t.tokenId],
      foreignColumns: [apiTokens.id],
      name: 'api_token_audit_token_fk',
    }).onDelete('cascade'),
  ],
) satisfies AnyPgTable;

export const accounts = pgTable(
  'accounts',
  {
    accountId: text('account_id').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    label: text('label'),
    profileDir: text('profile_dir').notNull(),
    uid: text('uid'),
    screenName: text('screen_name'),
    avatarUrl: text('avatar_url'),
    enabled: integer('enabled').notNull().default(1),
    rawJson: jsonb('raw_json'),
    cookiesJson: text('cookies_json'),
    configId: text('config_id'),
    sessionGeneration: integer('session_generation').notNull().default(0),
    sessionStatus: text('session_status').notNull().default('unknown'),
    sessionCheckedAt: integer('session_checked_at'),
    archivedAt: integer('archived_at'),
    displayOrder: integer('display_order'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_accounts_archived_updated').on(t.archivedAt, t.updatedAt, t.accountId),
    index('idx_accounts_owner_archived').on(t.ownerUserId, t.archivedAt, t.updatedAt),
    index('idx_accounts_owner_display_order').on(t.ownerUserId, t.displayOrder, t.accountId),
    uniqueIndex('uq_accounts_profile_dir').on(t.profileDir),
    uniqueIndex('uq_accounts_config_id')
      .on(t.configId)
      .where(sql`${t.configId} is not null`),
    foreignKey({ columns: [t.ownerUserId], foreignColumns: [appUsers.id], name: 'accounts_owner_user_fk' }),
  ],
) satisfies AnyPgTable;

// The FK ties an instance to one physical account lifetime, including writes
// from released collectors and Viewers that do not know about these tables.
export const viewerAccountInstances = pgTable('viewer_account_instances', {
  accountId: text('account_id')
    .primaryKey()
    .references(() => accounts.accountId, { onDelete: 'cascade', onUpdate: 'cascade' }),
  instanceId: uuid('instance_id').notNull().defaultRandom(),
  initialXmin: text('initial_xmin').notNull(),
});

// Retained receipts distinguish a replay from a later account using the same ID.
export const viewerAccountPurges = pgTable(
  'viewer_account_purges',
  {
    operationId: uuid('operation_id').primaryKey(),
    instanceId: uuid('instance_id'),
    owner: text('owner_user_id').notNull(),
    account: text('account_id').notNull(),
    profile: text('profile_dir').notNull(),
    stamp: bigint('stamp', { mode: 'number' }).notNull(),
    result: jsonb('result'),
    settled: boolean('settled').notNull().default(false),
  },
  (t) => [
    index('idx_viewer_purges_owner_account').on(t.owner, t.account),
    index('idx_viewer_purges_pending_profile')
      .on(t.profile)
      .where(sql`not settled`),
  ],
);

// Onboarding hand-off between the viewer (creates a request) and the collector
// (drives the browser login). The collector owns Playwright + the profiles
// volume, so it claims pending rows, streams the QR back, and on success writes
// the resulting account_id + profile_dir here for the viewer to surface.
export const accountOnboardingSessions = pgTable(
  'account_onboarding_sessions',
  {
    id: serial('id').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    targetAccountId: text('target_account_id').references(() => accounts.accountId, {
      onDelete: 'cascade',
      onUpdate: 'cascade',
    }),
    targetUid: text('target_uid'),
    label: text('label').notNull().default(''),
    // 'qr' (scan) or 'sms' (phone + relayed verification code).
    mode: text('mode').notNull().default('qr'),
    // pending → launching → awaiting_scan|awaiting_code|awaiting_verification → success|failed|expired|canceled
    status: text('status').notNull().default('pending'),
    phone: text('phone'),
    // SMS code relayed from the operator's phone into the modal.
    codeInput: text('code_input'),
    codeRequestedAt: integer('code_requested_at'),
    smsResendRequestedAt: integer('sms_resend_requested_at'),
    // Base64 PNG data URL of the QR image, refreshed by the collector.
    qrImage: text('qr_image'),
    qrExpiresAt: integer('qr_expires_at'),
    // Full-page screenshot + operator action relay for CAPTCHA-like manual
    // challenges that the collector cannot solve automatically.
    verificationImage: text('verification_image'),
    verificationPrompt: text('verification_prompt'),
    verificationInput: text('verification_input'),
    verificationRequestedAt: integer('verification_requested_at'),
    // The discovered Weibo UID + profile directory, populated on success.
    accountId: text('account_id'),
    profileDir: text('profile_dir'),
    error: text('error'),
    // Set when the collector claims the row so only one worker drives it.
    claimedAt: integer('claimed_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_onboarding_status_created').on(t.status, t.createdAt),
    index('idx_onboarding_owner_created').on(t.ownerUserId, t.createdAt),
    foreignKey({ columns: [t.ownerUserId], foreignColumns: [appUsers.id], name: 'onboarding_owner_user_fk' }),
    foreignKey({
      columns: [t.accountId],
      foreignColumns: [accounts.accountId],
      name: 'onboarding_account_fk',
    })
      .onUpdate('cascade')
      .onDelete('set null'),
  ],
) satisfies AnyPgTable;

export const groups = pgTable(
  'groups',
  {
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    name: text('name').notNull(),
    tracked: integer('tracked').notNull().default(1),
    lastPollAt: integer('last_poll_at'),
    webimServedAt: timestamp('webim_served_at', { withTimezone: true }),
    webimServedRetry: boolean('webim_served_retry').notNull().default(false),
    quoteRevision: bigint('quote_revision', { mode: 'number' }).notNull().default(0),
    displayOrder: integer('display_order'),
    rawJson: jsonb('raw_json'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.groupId] }),
    foreignKey({
      columns: [t.accountId],
      foreignColumns: [accounts.accountId],
      name: 'groups_account_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

/** Durable account-scoped incoming publications, acknowledged only after persistence. */
export const WEBIM_MAX_ATTEMPTS = 12;
export const webimInbox = pgTable(
  'webim_inbox',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    digest: text('digest').notNull(),
    payload: text('payload').notNull(),
    attempts: integer('attempts').notNull().default(0),
    targetMisses: integer('target_misses').notNull().default(0),
    nextAt: integer('next_at').notNull().default(0),
  },
  (t) => [
    uniqueIndex('uq_webim_inbox_event').on(t.accountId, t.groupId, t.digest),
    index('idx_webim_inbox_due')
      .on(t.accountId, t.groupId, sql`(${t.attempts} > 0 OR ${t.targetMisses} > 0)`, t.nextAt, t.id)
      .where(sql`attempts < ${sql.raw(String(WEBIM_MAX_ATTEMPTS))}`),
    foreignKey({
      columns: [t.accountId, t.groupId],
      foreignColumns: [groups.accountId, groups.groupId],
      name: 'webim_inbox_group_fk',
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  ],
);

/** Durable recall targets, including originals not yet present in local history. */
export const messageRecalls = pgTable(
  'message_recalls',
  {
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    messageId: text('message_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.groupId, t.messageId] }),
    foreignKey({
      columns: [t.accountId, t.groupId],
      foreignColumns: [groups.accountId, groups.groupId],
      name: 'message_recalls_group_fk',
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  ],
);

export const groupReadPositions = pgTable(
  'group_read_positions',
  {
    ownerUserId: text('owner_user_id')
      .notNull()
      .references(() => appUsers.id, { onDelete: 'cascade' }),
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    messageId: text('message_id').notNull(),
    messageTime: integer('message_time').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.ownerUserId, t.accountId, t.groupId] }),
    foreignKey({
      columns: [t.accountId, t.groupId],
      foreignColumns: [groups.accountId, groups.groupId],
      name: 'group_read_positions_group_fk',
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  ],
) satisfies AnyPgTable;

/** Exact visible-message count, maintained transactionally by a message trigger. */
export const groupMessageCounts = pgTable(
  'group_message_counts',
  {
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    messageCount: integer('message_count').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.groupId] }),
    foreignKey({
      columns: [t.accountId, t.groupId],
      foreignColumns: [groups.accountId, groups.groupId],
      name: 'group_message_counts_group_fk',
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  ],
) satisfies AnyPgTable;

export const users = pgTable(
  'users',
  {
    accountId: text('account_id').notNull(),
    uid: text('uid').notNull(),
    screenName: text('screen_name'),
    profileUrl: text('profile_url'),
    avatarUrl: text('avatar_url'),
    rawJson: jsonb('raw_json').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.uid] }),
    index('idx_users_screen_name_trgm').using('gin', t.screenName.op('gin_trgm_ops')),
    foreignKey({
      columns: [t.accountId],
      foreignColumns: [accounts.accountId],
      name: 'users_account_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

/** Durable per-group sender counters used by the Admin user-statistics view. */
export const userMessageStats = pgTable(
  'user_message_stats',
  {
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    senderUid: text('sender_uid').notNull(),
    messageCount: integer('message_count').notNull().default(0),
    lastMessageTime: integer('last_message_time'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.groupId, t.senderUid] }),
    index('idx_user_message_stats_rank').on(t.accountId, t.groupId, sql`${t.messageCount} DESC`, t.senderUid),
    foreignKey({
      columns: [t.accountId, t.groupId],
      foreignColumns: [groups.accountId, groups.groupId],
      name: 'user_message_stats_group_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

export const messages = pgTable(
  'messages',
  {
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    messageId: text('message_id').notNull(),
    messageTime: integer('message_time'),
    senderUid: text('sender_uid'),
    senderName: text('sender_name'),
    content: text('content'),
    messageType: integer('message_type'),
    subType: integer('sub_type'),
    mediaType: integer('media_type'),
    recallStatus: integer('recall_status'),
    recallPlaceholder: integer('recall_placeholder').notNull().default(0),
    isRecalled: integer('is_recalled').notNull().default(0),
    isSystem: integer('is_system').notNull().default(0),
    isDeleted: integer('is_deleted').notNull().default(0),
    deletedAt: integer('deleted_at'),
    messageKind: text('message_kind').notNull().default('user_message'),
    // Which ingestion path saved this row ('realtime', 'backfill', …) and whether
    // it may ever raise an alert. Set at persist time; alert_eligible only ever
    // upgrades 0 → 1, so re-crawling history can never demote a live message and
    // a matcher backfill can never alert on rows persisted index-only (F-A).
    source: text('source').notNull().default('unknown'),
    alertEligible: integer('alert_eligible').notNull().default(0),
    rawJson: jsonb('raw_json').notNull(),
    quote: jsonb('quote'),
    embeddingRevision: bigint('embedding_revision', { mode: 'number' }).notNull().default(1),
    insertedAt: integer('inserted_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.groupId, t.messageId] }),
    // Cover the bounded outbox sweep without loading archived message bodies.
    index('idx_messages_outbox_scan').on(t.accountId, t.groupId, t.messageId, t.alertEligible, t.isDeleted),
    index('idx_messages_account_group_time').on(t.accountId, t.groupId, t.messageTime),
    // Match realtime/cursor ordering exactly, including NULL times and numeric IDs.
    index('idx_messages_visible_order')
      .on(
        t.accountId,
        t.groupId,
        sql`coalesce(${t.messageTime}, 0) DESC`,
        sql`(${messageIdOrderExpr(t.messageId)}) DESC`,
        sql`${t.messageId} DESC`,
      )
      .where(sql`${t.isDeleted} = 0`),
    // Crawler extrema use message ID alone, independently of nullable/non-monotonic time.
    index('idx_messages_visible_mid_order')
      .on(t.accountId, t.groupId, sql`(${messageIdOrderExpr(t.messageId)}) DESC`, sql`${t.messageId} DESC`)
      .where(sql`${t.isDeleted} = 0`),
    index('idx_messages_visible_time')
      .on(t.accountId, t.groupId, t.messageTime)
      .where(sql`${t.isDeleted} = 0`),
    // Date-scoped rankings read only these keys; long UIDs use the existing
    // long-sender fallback instead of risking oversized B-tree entries.
    index('idx_messages_sender_stats_range')
      .on(t.accountId, t.groupId, t.messageTime, t.senderUid)
      .where(sql`${t.isDeleted} = 0 AND ${t.isSystem} = 0 AND char_length(${t.senderUid}) <= 128`),
    index('idx_messages_visible_media')
      .on(t.accountId, t.groupId, t.mediaType)
      .where(sql`${t.isDeleted} = 0`),
    index('idx_messages_visible_media_keys')
      .on(t.accountId, t.groupId, t.mediaType, t.messageTime, t.messageId)
      .where(sql`${t.isDeleted} = 0`),
    index('idx_messages_visible_system')
      .on(t.accountId, t.groupId, t.isSystem)
      .where(sql`${t.isDeleted} = 0`),
    index('idx_messages_visible_system_keys')
      .on(t.accountId, t.groupId, t.isSystem, t.messageTime, t.messageId)
      .where(sql`${t.isDeleted} = 0`),
    index('idx_messages_visible_type')
      .on(t.accountId, t.groupId, t.messageType)
      .where(sql`${t.isDeleted} = 0`),
    index('idx_messages_visible_type_keys')
      .on(t.accountId, t.groupId, t.messageType, t.messageTime, t.messageId)
      .where(sql`${t.isDeleted} = 0`),
    index('idx_messages_visible_sender_keys')
      .on(t.accountId, t.senderUid, t.groupId, t.messageTime, t.messageId)
      .where(sql`${t.isDeleted} = 0 AND char_length(${t.senderUid}) <= 128`),
    index('idx_messages_visible_long_sender_uids')
      .on(t.accountId, t.groupId, t.messageTime, t.messageId)
      .where(sql`${t.isDeleted} = 0 AND char_length(${t.senderUid}) > 128`),
    // Bound indexed nicknames, retaining a separate exact path for long ones.
    index('idx_messages_visible_sender_name_keys')
      .on(t.accountId, t.groupId, t.senderName, t.messageTime, t.messageId)
      .where(sql`${t.isDeleted} = 0 AND char_length(${t.senderName}) <= 128`),
    index('idx_messages_visible_long_sender_names')
      .on(t.accountId, t.groupId, t.messageTime, t.messageId)
      .where(sql`${t.isDeleted} = 0 AND char_length(${t.senderName}) > 128`),
    index('idx_messages_sender').on(t.accountId, t.senderUid),
    index('idx_messages_content_trgm').using('gin', t.content.op('gin_trgm_ops')),
    index('idx_messages_content_bigrams')
      .using('gin', sql`weibogroup_text_bigrams(${t.content})`)
      .where(sql`${t.isDeleted} = 0 AND ${t.content} IS NOT NULL`),
    index('idx_messages_sender_name_trgm').using('gin', t.senderName.op('gin_trgm_ops')),
    index('idx_messages_sender_bigrams')
      .using('gin', senderBigrams(t.senderName, t.senderUid))
      .where(sql`${t.isDeleted} = 0`),
    index('idx_messages_sender_uid_trgm').using('gin', t.senderUid.op('gin_trgm_ops')),
    // Quote resolution only needs candidate rows matching one of the source
    // texts. Pattern-ops indexes keep exact and prefix lookups bounded by the
    // account/group instead of scanning the whole message history.
    index('idx_messages_content_search')
      .on(
        t.accountId,
        t.groupId,
        sql`left(${t.content}, ${sql.raw(String(MESSAGE_TEXT_INDEX_PREFIX_LENGTH))}) text_pattern_ops`,
      )
      .where(sql`${t.content} IS NOT NULL`),
    index('idx_messages_quote_text_search')
      .on(
        t.accountId,
        t.groupId,
        sql`left((${t.quote}->>'text'), ${sql.raw(String(MESSAGE_TEXT_INDEX_PREFIX_LENGTH))}) text_pattern_ops`,
      )
      .where(sql`${t.quote} IS NOT NULL AND ${t.quote}->>'text' IS NOT NULL`),
    index('idx_messages_legacy_quote_tail_search')
      .on(
        t.accountId,
        t.groupId,
        sql`left(${legacyQuoteVisibleTextSql(t.content)}, ${sql.raw(String(MESSAGE_TEXT_INDEX_PREFIX_LENGTH))}) text_pattern_ops`,
      )
      .where(sql`${t.content} LIKE '「%'`),
    index('idx_messages_trash').on(t.isDeleted, t.deletedAt, t.accountId, t.groupId, t.messageId),
    foreignKey({
      columns: [t.accountId, t.groupId],
      foreignColumns: [groups.accountId, groups.groupId],
      name: 'messages_group_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

// Derived quote links must not hold the message/outbox acquisition transaction.
// Re-enqueue increments revision so an older repair cannot erase newer work.
export const quoteRepairJobs = pgTable(
  'quote_repair_jobs',
  {
    id: serial('id').primaryKey(),
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    messageId: text('message_id').notNull(),
    revision: integer('revision').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    nextRunAt: integer('next_run_at').notNull(),
  },
  (t) => [
    uniqueIndex('uq_quote_repair_message').on(t.accountId, t.groupId, t.messageId),
    index('idx_quote_repair_due').on(t.nextRunAt, t.id),
    foreignKey({
      columns: [t.accountId, t.groupId, t.messageId],
      foreignColumns: [messages.accountId, messages.groupId, messages.messageId],
      name: 'quote_repair_message_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

// Trigger-maintained projection of unresolved (missing messageId or sender) quote
// nodes across all depths 0..10. Replaces 23 reverse-quote expression indexes on
// messages with two tiny partial B-tree indexes queried via pure equality.
export const unlinkedQuoteRefs = pgTable(
  'unlinked_quote_refs',
  {
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    messageId: text('message_id').notNull(),
    depth: smallint('depth').notNull(),
    messageTime: integer('message_time'),
    quotedPrefix: text('quoted_prefix').notNull(),
    isTruncated: boolean('is_truncated').notNull().default(false),
  },
  (t) => [
    primaryKey({
      columns: [t.accountId, t.groupId, t.messageId, t.depth],
      name: 'unlinked_quote_refs_pk',
    }),
    index('idx_unlinked_quote_refs_exact')
      .on(t.accountId, t.groupId, t.quotedPrefix, t.messageTime)
      .where(sql`NOT ${t.isTruncated}`),
    index('idx_unlinked_quote_refs_truncated')
      .on(t.accountId, t.groupId, t.quotedPrefix, t.messageTime)
      .where(sql`${t.isTruncated}`),
    foreignKey({
      columns: [t.accountId, t.groupId, t.messageId],
      foreignColumns: [messages.accountId, messages.groupId, messages.messageId],
      name: 'unlinked_quote_refs_message_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

export const messageEmbeddings = pgTable(
  'message_embeddings',
  {
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    messageId: text('message_id').notNull(),
    model: text('model').notNull(),
    sourceRevision: bigint('source_revision', { mode: 'number' }).notNull(),
    embedding: vector('embedding', { dimensions: 1536 }),
    status: text('status').notNull().default('pending'),
    attemptCount: integer('attempt_count').notNull().default(0),
    nextRetryAt: integer('next_retry_at').notNull().default(0),
    claimedAt: integer('claimed_at'),
    claimOwner: text('claim_owner'),
    lastError: text('last_error'),
    embeddedAt: integer('embedded_at'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.groupId, t.messageId] }),
    index('idx_message_embeddings_work').on(t.status, t.nextRetryAt, t.updatedAt),
    index('idx_message_embeddings_model').on(t.model, t.status),
    index('idx_message_embeddings_cosine').using('hnsw', t.embedding.op('vector_cosine_ops')),
    foreignKey({
      columns: [t.accountId, t.groupId, t.messageId],
      foreignColumns: [messages.accountId, messages.groupId, messages.messageId],
      name: 'message_embeddings_message_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

export const messageAssets = pgTable(
  'message_assets',
  {
    id: serial('id').primaryKey(),
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    messageId: text('message_id').notNull(),
    assetType: text('asset_type').notNull(),
    assetKey: text('asset_key').notNull(),
    url: text('url'),
    title: text('title'),
    rawJson: jsonb('raw_json'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    unique().on(t.accountId, t.groupId, t.messageId, t.assetType, t.assetKey),
    index('idx_message_assets_audio_keys')
      .on(t.accountId, t.groupId, t.messageId)
      .where(
        sql`${t.assetType} = 'audio' OR (${t.assetType} = 'fid' AND ${t.title} = ${WEIBO_AUDIO_FID_MARKER})`.inlineParams(),
      ),
    index('idx_message_assets_missing_fid')
      .on(t.accountId, sql`${t.messageId} DESC`)
      .where(sql`${t.assetType} = 'fid' AND (${t.url} IS NULL OR ${t.url} = '')`),
    foreignKey({
      columns: [t.accountId, t.groupId, t.messageId],
      foreignColumns: [messages.accountId, messages.groupId, messages.messageId],
      name: 'message_assets_message_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

export const historyJobs = pgTable(
  'history_jobs',
  {
    id: serial('id').primaryKey(),
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    status: text('status').notNull().default('queued'),
    jobKind: text('job_kind').notNull().default('manual'),
    requestCount: integer('request_count').notNull().default(20),
    requestedPages: integer('requested_pages').notNull().default(1),
    intervalSeconds: integer('interval_seconds').notNull().default(6),
    durationSeconds: integer('duration_seconds').notNull().default(0),
    fetchedCount: integer('fetched_count').notNull().default(0),
    savedCount: integer('saved_count').notNull().default(0),
    exhausted: integer('exhausted').notNull().default(0),
    cursorMid: text('cursor_mid'),
    targetMid: text('target_mid'),
    sessionId: integer('session_id'),
    payloadJson: jsonb('payload_json'),
    error: text('error'),
    // Single-page-quantum scheduling: a worker claims a due job (next_run_at <= now,
    // lease free or expired), processes ONE page, and releases with the next due time.
    // Crash recovery = lease expiry; no bulk status reset needed.
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: integer('lease_expires_at'),
    // Fencing token: bumped on every claim. A stale worker whose lease expired and
    // was re-claimed by another worker carries an older generation, so its terminal
    // transition (complete/fail/cancel/progress) is rejected instead of clobbering
    // the new owner's state (bug-2026-07-15 defect 2).
    claimGeneration: integer('claim_generation').notNull().default(0),
    nextRunAt: integer('next_run_at').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    pagesDone: integer('pages_done').notNull().default(0),
    completionReason: text('completion_reason'),
    pausedAt: integer('paused_at'),
    retryOfJobId: integer('retry_of_job_id'),
    createdAt: integer('created_at').notNull(),
    startedAt: integer('started_at'),
    finishedAt: integer('finished_at'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_history_jobs_status_created').on(t.status, t.createdAt),
    index('idx_history_jobs_account_group_updated').on(t.accountId, t.groupId, t.updatedAt),
    index('idx_history_jobs_updated_id').on(t.updatedAt, t.id),
    index('idx_history_jobs_claim').on(t.accountId, t.status, t.nextRunAt),
    foreignKey({
      columns: [t.retryOfJobId],
      foreignColumns: [t.id],
      name: 'history_jobs_retry_of_fk',
    }).onDelete('set null'),
    foreignKey({
      columns: [t.accountId, t.groupId],
      foreignColumns: [groups.accountId, groups.groupId],
      name: 'history_jobs_group_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

// Exclusive per-account collector ownership (F1). One row per account; a worker
// may only drive an account's browser profile while it holds an unexpired lease.
export const accountLeases = pgTable('account_leases', {
  // Historical name: this is a lease key, normally the immutable configId and
  // temporarily a pre-login onboarding identifier, not an accounts FK.
  accountId: text('account_id').primaryKey(),
  owner: text('owner').notNull(),
  expiresAt: integer('expires_at').notNull(),
  acquiredAt: integer('acquired_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}) satisfies AnyPgTable;

// Viewer-to-collector acquisition handoff. Partial active-command uniqueness is
// defined in migration 0020 because Drizzle schema indexes do not model it here.
export const crawlCommands = pgTable(
  'crawl_commands',
  {
    id: serial('id').primaryKey(),
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    kind: text('kind').notNull(),
    payloadJson: jsonb('payload_json'),
    status: text('status').notNull().default('pending'),
    resultJson: jsonb('result_json'),
    error: text('error'),
    claimedBy: text('claimed_by'),
    claimedAt: integer('claimed_at'),
    expiresAt: integer('expires_at').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_crawl_commands_claim').on(t.status, t.accountId, t.createdAt),
    foreignKey({
      columns: [t.accountId, t.groupId],
      foreignColumns: [groups.accountId, groups.groupId],
      name: 'crawl_commands_group_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

export const workerHeartbeats = pgTable('worker_heartbeats', {
  workerKey: text('worker_key').primaryKey(),
  owner: text('owner').notNull(),
  sessionStatus: text('session_status').notNull().default('unknown'),
  breakerState: text('breaker_state').notNull().default('closed'),
  lastBeatAt: integer('last_beat_at').notNull(),
  lastRealtimeAt: integer('last_realtime_at'),
  lastPollOkAt: integer('last_poll_ok_at'),
  requestsLastMin: integer('requests_last_min').notNull().default(0),
  externalRequestsPending: integer('external_requests_pending').notNull().default(0),
  countersJson: jsonb('counters_json'),
  updatedAt: integer('updated_at').notNull(),
}) satisfies AnyPgTable;

export const crawlSessions = pgTable(
  'crawl_sessions',
  {
    id: serial('id').primaryKey(),
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    // A: newest message ID when this session started — immutable after creation.
    sessionNewest: text('session_newest').notNull(),
    // B: oldest message ID reached so far; decreases as history / gap-fill progresses.
    sessionOldest: text('session_oldest').notNull(),
    // NULL  → gap to the previous session is not yet filled.
    // non-NULL → gap is sealed; value is the unix timestamp when it was confirmed.
    gapFilledAt: integer('gap_filled_at'),
    lastPollAt: integer('last_poll_at'),
    lastHistoryAt: integer('last_history_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    // Authoritative chronological order = the monotonic insert sequence (id), which
    // survives a backward host-clock step that a created_at ordering does not
    // (bug-2026-07-15 defect 1). created_at is display/audit metadata only.
    index('idx_crawl_sessions_account_group_id').on(t.accountId, t.groupId, t.id),
    foreignKey({
      columns: [t.accountId, t.groupId],
      foreignColumns: [groups.accountId, groups.groupId],
      name: 'crawl_sessions_group_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

export const userProfiles = pgTable(
  'user_profiles',
  {
    uid: text('uid').primaryKey(),
    screenName: text('screen_name'),
    gender: text('gender'),
    birthday: text('birthday'),
    location: text('location'),
    education: text('education'),
    workExperience: text('work_experience'),
    sunshineCredit: integer('sunshine_credit'),
    registeredAt: text('registered_at'),
    statusesCount: integer('statuses_count'),
    friendsCount: integer('friends_count'),
    followersCount: integer('followers_count'),
    description: text('description'),
    profileUrl: text('profile_url'),
    avatarUrl: text('avatar_url'),
    avatarHdUrl: text('avatar_hd_url'),
    weiboLevel: integer('weibo_level'),
    memberLevel: integer('member_level'),
    verified: integer('verified').notNull().default(0),
    verifiedType: integer('verified_type'),
    verifiedReason: text('verified_reason'),
    rawJson: jsonb('raw_json'),
    scrapedAt: integer('scraped_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('idx_user_profiles_screen_name').on(t.screenName)],
) satisfies AnyPgTable;

export const groupMembers = pgTable(
  'group_members',
  {
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    uid: text('uid').notNull(),
    firstSeenAt: integer('first_seen_at').notNull(),
    lastSeenAt: integer('last_seen_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.groupId, t.uid] }),
    index('idx_group_members_uid').on(t.uid),
    foreignKey({
      columns: [t.accountId, t.groupId],
      foreignColumns: [groups.accountId, groups.groupId],
      name: 'group_members_group_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

export const proxyCache = pgTable(
  'proxy_cache',
  {
    cacheKey: text('cache_key').primaryKey(),
    contentType: text('content_type').notNull(),
    data: pgBytea('data').notNull(),
    expiresAt: integer('expires_at'),
  },
  (t) => [index('idx_proxy_cache_expires').on(t.expiresAt)],
) satisfies AnyPgTable;

/**
 * Emoji images discovered in legacy Weibo message content.
 *
 * These are durable assets rather than entries in the short-lived media proxy
 * cache: old message history can refer to an emoji long after the upstream
 * CDN URL has changed or the frontend bundle has been rebuilt.
 */
export const weiboEmojiAssets = pgTable(
  'weibo_emoji_assets',
  {
    filename: text('filename').primaryKey(),
    sourceUrl: text('source_url').notNull(),
    contentType: text('content_type').notNull(),
    data: pgBytea('data').notNull(),
    fetchedAt: integer('fetched_at').notNull(),
  },
  (t) => [
    index('idx_weibo_emoji_assets_fetched').on(t.fetchedAt),
    check(
      'weibo_emoji_assets_filename_check',
      sql`${t.filename} ~* '^[A-Za-z0-9][A-Za-z0-9._-]{0,158}\\.(png|gif)$'`,
    ),
    check('weibo_emoji_assets_content_type_check', sql`${t.contentType} in ('image/png', 'image/gif')`),
  ],
) satisfies AnyPgTable;

export const notificationChannels = pgTable(
  'notification_channels',
  {
    platform: text('platform').notNull(),
    channelConfigId: integer('channel_config_id').notNull(),
    ownerUserId: text('owner_user_id').notNull(),
    locale: text('locale').$type<SupportedLocale>().notNull().default('zh-CN'),
    enabled: integer('enabled').notNull().default(1),
    deletedAt: integer('deleted_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.platform, t.channelConfigId] }),
    unique('uq_notification_channels_scope').on(t.platform, t.channelConfigId, t.ownerUserId),
    index('idx_notification_channels_owner').on(t.ownerUserId, t.deletedAt, t.platform, t.channelConfigId),
    check('notification_channels_platform_check', sql`${t.platform} in ('telegram', 'discord')`),
    check('notification_channels_enabled_check', sql`${t.enabled} in (0, 1)`),
    check('notification_channels_locale_check', sql`${t.locale} in ('zh-CN', 'en')`),
    foreignKey({
      columns: [t.ownerUserId],
      foreignColumns: [appUsers.id],
      name: 'notification_channels_owner_user_fk',
    }),
  ],
) satisfies AnyPgTable;

export const telegramBots = pgTable(
  'telegram_bots',
  {
    id: serial('id').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    label: text('label').notNull(),
    botToken: text('bot_token').notNull(),
    enabled: integer('enabled').notNull().default(1),
    proxyType: text('proxy_type').notNull().default(''),
    proxyHost: text('proxy_host').notNull().default(''),
    proxyPort: integer('proxy_port').notNull().default(0),
    proxyUsername: text('proxy_username').notNull().default(''),
    proxyPassword: text('proxy_password').notNull().default(''),
    apiRoot: text('api_root').notNull().default(''),
    defaultTarget: text('default_target').notNull().default(''),
    remarks: text('remarks').notNull().default(''),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_telegram_bots_owner').on(t.ownerUserId, t.id),
    foreignKey({
      columns: [t.ownerUserId],
      foreignColumns: [appUsers.id],
      name: 'telegram_bots_owner_user_fk',
    }),
  ],
) satisfies AnyPgTable;

export const discordConfigs = pgTable(
  'discord_configs',
  {
    id: serial('id').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    label: text('label').notNull(),
    botToken: text('bot_token').notNull(),
    applicationId: text('application_id').notNull().default(''),
    enabled: integer('enabled').notNull().default(1),
    proxyType: text('proxy_type').notNull().default(''),
    proxyHost: text('proxy_host').notNull().default(''),
    proxyPort: integer('proxy_port').notNull().default(0),
    proxyUsername: text('proxy_username').notNull().default(''),
    proxyPassword: text('proxy_password').notNull().default(''),
    apiBase: text('api_base').notNull().default(''),
    defaultTarget: text('default_target').notNull().default(''),
    remarks: text('remarks').notNull().default(''),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_discord_configs_owner').on(t.ownerUserId, t.id),
    foreignKey({
      columns: [t.ownerUserId],
      foreignColumns: [appUsers.id],
      name: 'discord_configs_owner_user_fk',
    }),
  ],
) satisfies AnyPgTable;

// ── Outbox / queue tables (DB-driven alert pipeline) ───────────────────────

export const alertEvents = pgTable(
  'alert_events',
  {
    id: serial('id').primaryKey(),
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    messageId: text('message_id').notNull(),
    source: text('source').notNull().default(''),
    payloadJson: text('payload_json').notNull(),
    status: text('status').notNull().default('pending'),
    error: text('error'),
    claimedAt: integer('claimed_at'),
    processedAt: integer('processed_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    unique('uq_alert_events_msg').on(t.accountId, t.groupId, t.messageId),
    index('idx_alert_events_status').on(t.status),
    foreignKey({
      columns: [t.accountId, t.groupId, t.messageId],
      foreignColumns: [messages.accountId, messages.groupId, messages.messageId],
      name: 'alert_events_message_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

/** Snapshot of a legacy empty recall outbox, before it is reused for the original. */
export const recallEventRepairs = pgTable('recall_event_repairs', {
  alertEventId: integer('alert_event_id')
    .primaryKey()
    .references(() => alertEvents.id, { onDelete: 'cascade' }),
  priorState: jsonb('prior_state').notNull(),
});

export const pushTargets = pgTable(
  'push_targets',
  {
    id: serial('id').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    platform: text('platform').notNull(),
    channelConfigId: integer('channel_config_id').notNull(),
    chatId: text('chat_id').notNull(),
    chatType: text('chat_type').notNull().default(''),
    displayName: text('display_name').notNull().default(''),
    username: text('username').notNull().default(''),
    source: text('source').notNull().default('manual'),
    enabled: integer('enabled').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_push_targets_owner').on(t.ownerUserId, t.id),
    unique('uq_push_targets_platform_channel_chat').on(t.platform, t.channelConfigId, t.chatId),
    index('idx_push_targets_platform_channel').on(t.platform, t.channelConfigId, t.enabled),
    foreignKey({
      columns: [t.ownerUserId],
      foreignColumns: [appUsers.id],
      name: 'push_targets_owner_user_fk',
    }),
    unique('uq_push_targets_rule_scope').on(t.id, t.ownerUserId, t.platform, t.channelConfigId),
    unique('uq_push_targets_destination_scope').on(t.id, t.ownerUserId, t.platform),
    foreignKey({
      columns: [t.platform, t.channelConfigId, t.ownerUserId],
      foreignColumns: [
        notificationChannels.platform,
        notificationChannels.channelConfigId,
        notificationChannels.ownerUserId,
      ],
      name: 'push_targets_channel_scope_fk',
    }).onUpdate('cascade'),
  ],
) satisfies AnyPgTable;

export const whitelistGrants = pgTable(
  'whitelist_grants',
  {
    id: serial('id').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    platform: text('platform').notNull(),
    channelConfigId: integer('channel_config_id').notNull(),
    chatId: text('chat_id').notNull(),
    chatType: text('chat_type').notNull().default(''),
    displayName: text('display_name').notNull().default(''),
    userId: text('user_id').notNull().default(''),
    userName: text('user_name').notNull().default(''),
    level: text('level').notNull().default('viewer'),
    source: text('source').notNull().default('backend'),
    authCodeId: integer('auth_code_id'),
    enabled: integer('enabled').notNull().default(1),
    verifiedAt: integer('verified_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_whitelist_grants_owner').on(t.ownerUserId, t.id),
    unique('uq_whitelist_grants_platform_channel_chat_user').on(
      t.platform,
      t.channelConfigId,
      t.chatId,
      t.userId,
    ),
    index('idx_whitelist_grants_scope').on(t.platform, t.channelConfigId, t.chatId, t.enabled),
    foreignKey({
      columns: [t.ownerUserId],
      foreignColumns: [appUsers.id],
      name: 'whitelist_grants_owner_user_fk',
    }),
    foreignKey({
      columns: [t.platform, t.channelConfigId, t.ownerUserId],
      foreignColumns: [
        notificationChannels.platform,
        notificationChannels.channelConfigId,
        notificationChannels.ownerUserId,
      ],
      name: 'whitelist_grants_channel_scope_fk',
    }).onUpdate('cascade'),
  ],
) satisfies AnyPgTable;

export const authCodes = pgTable(
  'auth_codes',
  {
    id: serial('id').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    code: text('code').notNull().unique(),
    level: text('level').notNull().default('admin'),
    note: text('note').notNull().default(''),
    maxUses: integer('max_uses').notNull().default(1),
    usedCount: integer('used_count').notNull().default(0),
    expiresAt: integer('expires_at').notNull(),
    createdBy: text('created_by').notNull().default('admin'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('idx_auth_codes_owner').on(t.ownerUserId, t.id),
    foreignKey({ columns: [t.ownerUserId], foreignColumns: [appUsers.id], name: 'auth_codes_owner_user_fk' }),
  ],
) satisfies AnyPgTable;

export const monitorRules = pgTable(
  'monitor_rules',
  {
    id: serial('id').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    platform: text('platform').notNull(),
    name: text('name').notNull().default(''),
    keywords: jsonb('keywords').notNull().default([]),
    matchType: text('match_type').notNull().default('contains'),
    sourceAccounts: jsonb('source_accounts').notNull().default([]),
    sourceGroups: jsonb('source_groups').notNull().default([]),
    sourceSenderUids: jsonb('source_sender_uids').notNull().default([]),
    sourceSenderNames: jsonb('source_sender_names').notNull().default([]),
    ingestSources: jsonb('ingest_sources').notNull().default(['realtime', 'latest-poll']),
    enabled: integer('enabled').notNull().default(1),
    createdBy: text('created_by').notNull().default('admin'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_monitor_rules_owner').on(t.ownerUserId, t.id),
    index('idx_monitor_rules_platform_enabled').on(t.platform, t.enabled),
    unique('uq_monitor_rules_destination_scope').on(t.id, t.ownerUserId, t.platform),
    foreignKey({
      columns: [t.ownerUserId],
      foreignColumns: [appUsers.id],
      name: 'monitor_rules_owner_user_fk',
    }),
  ],
) satisfies AnyPgTable;

/**
 * Delivery routes are intentionally separate from monitor conditions. A rule
 * is matched once, then every enabled destination fans out to its own durable
 * push job. Targets keep the Bot/channel identity, so one rule may route to
 * multiple chats through multiple Bot configurations without duplicating the
 * matching condition or its hit history.
 */
export const monitorRuleDestinations = pgTable(
  'monitor_rule_destinations',
  {
    id: serial('id').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    platform: text('platform').notNull(),
    ruleId: integer('rule_id').notNull(),
    targetId: integer('target_id').notNull(),
    template: text('template').notNull().default(''),
    pushStrategy: jsonb('push_strategy').notNull().default({}),
    enabled: integer('enabled').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    unique('uq_monitor_rule_destinations_rule_target').on(t.ruleId, t.targetId),
    index('idx_monitor_rule_destinations_rule_enabled').on(t.ruleId, t.enabled),
    index('idx_monitor_rule_destinations_target').on(t.targetId),
    foreignKey({
      columns: [t.ruleId, t.ownerUserId, t.platform],
      foreignColumns: [monitorRules.id, monitorRules.ownerUserId, monitorRules.platform],
      name: 'monitor_rule_destinations_rule_scope_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
    foreignKey({
      columns: [t.targetId, t.ownerUserId, t.platform],
      foreignColumns: [pushTargets.id, pushTargets.ownerUserId, pushTargets.platform],
      name: 'monitor_rule_destinations_target_scope_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

export const ruleHits = pgTable(
  'rule_hits',
  {
    id: serial('id').primaryKey(),
    ruleId: integer('rule_id').notNull(),
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    messageId: text('message_id').notNull(),
    matchedKeyword: text('matched_keyword').notNull().default(''),
    messageTime: integer('message_time'),
    senderUid: text('sender_uid'),
    senderName: text('sender_name'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    unique('uq_rule_hits_rule_message_keyword').on(
      t.ruleId,
      t.accountId,
      t.groupId,
      t.messageId,
      t.matchedKeyword,
    ),
    index('idx_rule_hits_rule_time').on(t.ruleId, t.messageTime),
    foreignKey({
      columns: [t.ruleId],
      foreignColumns: [monitorRules.id],
      name: 'rule_hits_rule_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.accountId, t.groupId, t.messageId],
      foreignColumns: [messages.accountId, messages.groupId, messages.messageId],
      name: 'rule_hits_message_fk',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
  ],
) satisfies AnyPgTable;

export const pushJobs = pgTable(
  'push_jobs',
  {
    id: serial('id').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    alertEventId: integer('alert_event_id'),
    platform: text('platform').notNull(),
    channelConfigId: integer('channel_config_id').notNull(),
    ruleId: integer('rule_id'),
    destinationId: integer('destination_id'),
    targetChat: text('target_chat').notNull(),
    ruleHitIds: integer('rule_hit_ids').array().notNull().default([]),
    recallRepair: jsonb('recall_repair'),
    alertJson: text('alert_json').notNull(),
    template: text('template'),
    status: text('status').notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    nextRetryAt: integer('next_retry_at'),
    lastError: text('last_error'),
    claimedAt: integer('claimed_at'),
    claimToken: text('claim_token'),
    sentAt: integer('sent_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_push_jobs_owner').on(t.ownerUserId, t.createdAt),
    unique('uq_push_jobs_alert_destination').on(t.alertEventId, t.destinationId),
    index('idx_push_jobs_platform_status_retry').on(t.platform, t.status, t.nextRetryAt),
    index('idx_push_jobs_platform_channel_created').on(t.platform, t.channelConfigId, t.createdAt),
    foreignKey({
      columns: [t.alertEventId],
      foreignColumns: [alertEvents.id],
      name: 'push_jobs_alert_event_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.ruleId],
      foreignColumns: [monitorRules.id],
      name: 'push_jobs_rule_fk',
    }).onDelete('set null'),
    foreignKey({
      columns: [t.destinationId],
      foreignColumns: [monitorRuleDestinations.id],
      name: 'push_jobs_destination_fk',
    }).onDelete('set null'),
    foreignKey({ columns: [t.ownerUserId], foreignColumns: [appUsers.id], name: 'push_jobs_owner_user_fk' }),
    foreignKey({
      columns: [t.platform, t.channelConfigId, t.ownerUserId],
      foreignColumns: [
        notificationChannels.platform,
        notificationChannels.channelConfigId,
        notificationChannels.ownerUserId,
      ],
      name: 'push_jobs_channel_scope_fk',
    }).onUpdate('cascade'),
  ],
) satisfies AnyPgTable;

export const activityLogs = pgTable(
  'activity_logs',
  {
    id: serial('id').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    kind: text('kind').notNull(),
    platform: text('platform').notNull().default(''),
    channelConfigId: integer('channel_config_id').notNull().default(0),
    chatId: text('chat_id').notNull().default(''),
    userId: text('user_id').notNull().default(''),
    action: text('action').notNull(),
    detailJson: jsonb('detail_json').notNull().default({}),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('idx_activity_logs_owner').on(t.ownerUserId, t.createdAt),
    index('idx_activity_logs_kind_created').on(t.kind, t.createdAt),
    index('idx_activity_logs_chat_created').on(t.chatId, t.createdAt),
    foreignKey({
      columns: [t.ownerUserId],
      foreignColumns: [appUsers.id],
      name: 'activity_logs_owner_user_fk',
    }),
  ],
) satisfies AnyPgTable;

/** Collector handoff for a single owned post. Expired leases cannot publish results. */
export const postReads = pgTable(
  'post_reads',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.accountId, { onDelete: 'cascade', onUpdate: 'cascade' }),
    ownerUserId: text('owner_user_id')
      .notNull()
      .references(() => appUsers.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    status: text('status').notNull(),
    expiresAt: integer('expires_at').notNull(),
    result: jsonb('result'),
    error: text('error'),
  },
  (t) => [
    uniqueIndex('uq_post_reads_active')
      .on(t.accountId, t.ownerUserId, t.url)
      .where(sql`${t.status} in ('pending','running')`),
    index('idx_post_reads_expiry').on(t.expiresAt),
  ],
) satisfies AnyPgTable;

/** Viewer write receipts survive HTTP disconnects and account removal. */
export const viewerSendReceipts = pgTable(
  'viewer_send_receipts',
  {
    ownerUserId: text('owner_user_id').notNull(),
    requestKey: text('request_key').notNull(),
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    requestHash: text('request_hash').notNull(),
    operation: text('operation').notNull(),
    state: text('state').notNull(),
    result: jsonb('result'),
    statusCode: integer('status_code'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.ownerUserId, t.requestKey] }),
    index('idx_viewer_send_unsettled').on(t.state, t.createdAt),
  ],
);
