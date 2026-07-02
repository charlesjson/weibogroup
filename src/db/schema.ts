import { pgTable, text, integer, jsonb, primaryKey, index, unique, serial, customType, foreignKey } from 'drizzle-orm/pg-core';

// Field names are camelCase and map to the existing snake_case columns, so
// `db.select()` results keep the camelCase keys the API/frontend already read.
// Integer flags (enabled/tracked/verified/isSystem) stay plain numbers (0/1) —
// NOT { mode: 'boolean' } — to preserve the exact return shapes consumers expect.

const pgBytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
});

export const accounts = pgTable('accounts', {
  accountId: text('account_id').primaryKey(),
  label: text('label'),
  profileDir: text('profile_dir').notNull(),
  uid: text('uid'),
  screenName: text('screen_name'),
  avatarUrl: text('avatar_url'),
  enabled: integer('enabled').notNull().default(1),
  rawJson: jsonb('raw_json'),
  cookiesJson: text('cookies_json'),
  configId: text('config_id'),
  updatedAt: integer('updated_at').notNull(),
});

// Onboarding hand-off between the viewer (creates a request) and the collector
// (drives the browser login). The collector owns Playwright + the profiles
// volume, so it claims pending rows, streams the QR back, and on success writes
// the resulting account_id + profile_dir here for the viewer to surface.
export const accountOnboardingSessions = pgTable(
  'account_onboarding_sessions',
  {
    id: serial('id').primaryKey(),
    label: text('label').notNull().default(''),
    // 'qr' (scan) or 'sms' (phone + relayed verification code).
    mode: text('mode').notNull().default('qr'),
    // pending → launching → awaiting_scan|awaiting_code → success|failed|expired|canceled
    status: text('status').notNull().default('pending'),
    phone: text('phone'),
    // SMS code relayed from the operator's phone into the modal.
    codeInput: text('code_input'),
    codeRequestedAt: integer('code_requested_at'),
    // Base64 PNG data URL of the QR image, refreshed by the collector.
    qrImage: text('qr_image'),
    qrExpiresAt: integer('qr_expires_at'),
    // The discovered Weibo UID + profile directory, populated on success.
    accountId: text('account_id'),
    profileDir: text('profile_dir'),
    error: text('error'),
    // Set when the collector claims the row so only one worker drives it.
    claimedAt: integer('claimed_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('idx_onboarding_status_created').on(t.status, t.createdAt)],
);

export const groups = pgTable(
  'groups',
  {
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    name: text('name').notNull(),
    tracked: integer('tracked').notNull().default(1),
    rawJson: jsonb('raw_json'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.groupId] })],
);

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
  (t) => [primaryKey({ columns: [t.accountId, t.uid] })],
);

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
    isRecalled: integer('is_recalled').notNull().default(0),
    isSystem: integer('is_system').notNull().default(0),
    isDeleted: integer('is_deleted').notNull().default(0),
    messageKind: text('message_kind').notNull().default('user_message'),
    // Which ingestion path saved this row ('realtime', 'backfill', …) and whether
    // it may ever raise an alert. Set at persist time; alert_eligible only ever
    // upgrades 0 → 1, so re-crawling history can never demote a live message and
    // a matcher backfill can never alert on rows persisted index-only (F-A).
    source: text('source').notNull().default('unknown'),
    alertEligible: integer('alert_eligible').notNull().default(0),
    rawJson: jsonb('raw_json').notNull(),
    insertedAt: integer('inserted_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.groupId, t.messageId] }),
    index('idx_messages_account_group_time').on(t.accountId, t.groupId, t.messageTime),
    index('idx_messages_search').on(t.senderName, t.senderUid),
    index('idx_messages_sender').on(t.accountId, t.senderUid),
    // content full-text search is accelerated by idx_messages_content_trgm (GIN + pg_trgm) — see migration 0009
  ],
);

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
  (t) => [unique().on(t.accountId, t.groupId, t.messageId, t.assetType, t.assetKey)],
);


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
    error: text('error'),
    // Single-page-quantum scheduling: a worker claims a due job (next_run_at <= now,
    // lease free or expired), processes ONE page, and releases with the next due time.
    // Crash recovery = lease expiry; no bulk status reset needed.
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: integer('lease_expires_at'),
    nextRunAt: integer('next_run_at').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    pagesDone: integer('pages_done').notNull().default(0),
    completionReason: text('completion_reason'),
    createdAt: integer('created_at').notNull(),
    startedAt: integer('started_at'),
    finishedAt: integer('finished_at'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_history_jobs_status_created').on(t.status, t.createdAt),
    index('idx_history_jobs_account_group_updated').on(t.accountId, t.groupId, t.updatedAt),
    index('idx_history_jobs_claim').on(t.accountId, t.status, t.nextRunAt),
  ],
);

// Exclusive per-account collector ownership (F1). One row per account; a worker
// may only drive an account's browser profile while it holds an unexpired lease.
export const accountLeases = pgTable('account_leases', {
  accountId: text('account_id').primaryKey(),
  owner: text('owner').notNull(),
  expiresAt: integer('expires_at').notNull(),
  acquiredAt: integer('acquired_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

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
    index('idx_crawl_sessions_account_group').on(t.accountId, t.groupId, t.createdAt),
  ],
);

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
);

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
  ],
);

export const proxyCache = pgTable(
  'proxy_cache',
  {
    cacheKey: text('cache_key').primaryKey(),
    contentType: text('content_type').notNull(),
    data: pgBytea('data').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('idx_proxy_cache_expires').on(t.expiresAt)],
);

export const keywordAlerts = pgTable(
  'keyword_alerts',
  {
    id: serial('id').primaryKey(),
    keyword: text('keyword').notNull().unique(),
    enabled: integer('enabled').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
);

export const keywordHits = pgTable(
  'keyword_hits',
  {
    id: serial('id').primaryKey(),
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    messageId: text('message_id').notNull(),
    keyword: text('keyword').notNull(),
    messageTime: integer('message_time'),
    senderUid: text('sender_uid'),
    senderName: text('sender_name'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    unique().on(t.accountId, t.groupId, t.messageId, t.keyword),
    index('idx_keyword_hits_keyword_time').on(t.keyword, t.messageTime),
    index('idx_keyword_hits_account_group_time').on(t.accountId, t.groupId, t.messageTime),
    foreignKey({
      columns: [t.accountId, t.groupId, t.messageId],
      foreignColumns: [messages.accountId, messages.groupId, messages.messageId],
      name: 'keyword_hits_message_fk',
    }).onUpdate('cascade').onDelete('cascade'),
  ],
);

export const telegramBots = pgTable(
  'telegram_bots',
  {
    id: serial('id').primaryKey(),
    label: text('label').notNull(),
    botToken: text('bot_token').notNull(),
    chatId: text('chat_id').notNull(),
    targetChats: text('target_chats').notNull().default(''),
    keywords: text('keywords').notNull().default(''),
    messageTemplate: text('message_template').notNull().default(''),
    enabled: integer('enabled').notNull().default(1),
    proxyType: text('proxy_type').notNull().default(''),
    proxyHost: text('proxy_host').notNull().default(''),
    proxyPort: integer('proxy_port').notNull().default(0),
    proxyUsername: text('proxy_username').notNull().default(''),
    proxyPassword: text('proxy_password').notNull().default(''),
    filterAccounts: text('filter_accounts').notNull().default(''),
    filterGroups: text('filter_groups').notNull().default(''),
    // Comma/space separated Telegram chat IDs allowed to run config commands
    // (/addkeyword, /mute, …). Empty = no one may change config (read-only /status).
    adminChatIds: text('admin_chat_ids').notNull().default(''),
    apiRoot: text('api_root').notNull().default(''),
    defaultTarget: text('default_target').notNull().default(''),
    remarks: text('remarks').notNull().default(''),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
);

export const discordConfigs = pgTable(
  'discord_configs',
  {
    id: serial('id').primaryKey(),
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
);

export const telegramRoutes = pgTable(
  'telegram_routes',
  {
    id: serial('id').primaryKey(),
    botId: integer('bot_id').notNull(),
    label: text('label').notNull().default(''),
    targetChats: text('target_chats').notNull().default(''),
    keywords: text('keywords').notNull().default(''),
    messageTemplate: text('message_template').notNull().default(''),
    enabled: integer('enabled').notNull().default(1),
    filterAccounts: text('filter_accounts').notNull().default(''),
    filterGroups: text('filter_groups').notNull().default(''),
    filterSenderUids: text('filter_sender_uids').notNull().default(''),
    filterSenderNames: text('filter_sender_names').notNull().default(''),
    commandManaged: integer('command_managed').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_telegram_routes_bot_updated').on(t.botId, t.updatedAt),
    index('idx_telegram_routes_enabled').on(t.enabled),
    foreignKey({
      columns: [t.botId],
      foreignColumns: [telegramBots.id],
      name: 'telegram_routes_bot_fk',
    }).onDelete('cascade'),
  ],
);

export const keywordHitDeliveries = pgTable(
  'keyword_hit_deliveries',
  {
    id: serial('id').primaryKey(),
    hitId: integer('hit_id').notNull(),
    botId: integer('bot_id').notNull(),
    botLabel: text('bot_label').notNull(),
    source: text('source').notNull().default(''),
    targetCount: integer('target_count').notNull().default(0),
    successCount: integer('success_count').notNull().default(0),
    failureCount: integer('failure_count').notNull().default(0),
    lastError: text('last_error'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    unique().on(t.hitId, t.botId),
    index('idx_keyword_hit_deliveries_bot_updated').on(t.botId, t.updatedAt),
    index('idx_keyword_hit_deliveries_hit').on(t.hitId),
    foreignKey({
      columns: [t.hitId],
      foreignColumns: [keywordHits.id],
      name: 'keyword_hit_deliveries_hit_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.botId],
      foreignColumns: [telegramBots.id],
      name: 'keyword_hit_deliveries_bot_fk',
    }).onUpdate('cascade').onDelete('cascade'),
  ],
);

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
  ],
);

export const telegramJobs = pgTable(
  'telegram_jobs',
  {
    id: serial('id').primaryKey(),
    alertEventId: integer('alert_event_id'),
    routeId: integer('route_id'),
    botId: integer('bot_id').notNull(),
    targetChat: text('target_chat').notNull(),
    keywords: text('keywords').array().notNull().default([]),
    keywordHitIds: integer('keyword_hit_ids').array().notNull().default([]),
    alertJson: text('alert_json').notNull(),
    template: text('template'),
    status: text('status').notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    nextRetryAt: integer('next_retry_at'),
    lastError: text('last_error'),
    claimedAt: integer('claimed_at'),
    sentAt: integer('sent_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    unique('uq_telegram_jobs_alert_route_target').on(t.alertEventId, t.routeId, t.targetChat),
    index('idx_telegram_jobs_status_retry').on(t.status, t.nextRetryAt),
    index('idx_telegram_jobs_bot_created').on(t.botId, t.createdAt),
    foreignKey({
      columns: [t.alertEventId],
      foreignColumns: [alertEvents.id],
      name: 'telegram_jobs_alert_event_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.routeId],
      foreignColumns: [telegramRoutes.id],
      name: 'telegram_jobs_route_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.botId],
      foreignColumns: [telegramBots.id],
      name: 'telegram_jobs_bot_fk',
    }).onDelete('cascade'),
  ],
);

export const pushTargets = pgTable(
  'push_targets',
  {
    id: serial('id').primaryKey(),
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
    unique('uq_push_targets_platform_channel_chat').on(t.platform, t.channelConfigId, t.chatId),
    index('idx_push_targets_platform_channel').on(t.platform, t.channelConfigId, t.enabled),
  ],
);

export const whitelistGrants = pgTable(
  'whitelist_grants',
  {
    id: serial('id').primaryKey(),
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
    unique('uq_whitelist_grants_platform_channel_chat_user').on(t.platform, t.channelConfigId, t.chatId, t.userId),
    index('idx_whitelist_grants_scope').on(t.platform, t.channelConfigId, t.chatId, t.enabled),
  ],
);

export const authCodes = pgTable(
  'auth_codes',
  {
    id: serial('id').primaryKey(),
    code: text('code').notNull().unique(),
    level: text('level').notNull().default('admin'),
    note: text('note').notNull().default(''),
    maxUses: integer('max_uses').notNull().default(1),
    usedCount: integer('used_count').notNull().default(0),
    expiresAt: integer('expires_at').notNull(),
    createdBy: text('created_by').notNull().default('admin'),
    createdAt: integer('created_at').notNull(),
  },
);

export const monitorRules = pgTable(
  'monitor_rules',
  {
    id: serial('id').primaryKey(),
    platform: text('platform').notNull(),
    channelConfigId: integer('channel_config_id').notNull(),
    targetId: integer('target_id').notNull(),
    name: text('name').notNull().default(''),
    keywords: jsonb('keywords').notNull().default([]),
    matchType: text('match_type').notNull().default('contains'),
    sourceAccounts: jsonb('source_accounts').notNull().default([]),
    sourceGroups: jsonb('source_groups').notNull().default([]),
    sourceSenderUids: jsonb('source_sender_uids').notNull().default([]),
    sourceSenderNames: jsonb('source_sender_names').notNull().default([]),
    template: text('template').notNull().default(''),
    pushStrategy: jsonb('push_strategy').notNull().default({}),
    enabled: integer('enabled').notNull().default(1),
    createdBy: text('created_by').notNull().default('admin'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_monitor_rules_platform_channel_enabled').on(t.platform, t.channelConfigId, t.enabled),
    index('idx_monitor_rules_target').on(t.targetId),
    foreignKey({
      columns: [t.targetId],
      foreignColumns: [pushTargets.id],
      name: 'monitor_rules_target_fk',
    }).onDelete('cascade'),
  ],
);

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
    unique('uq_rule_hits_rule_message_keyword').on(t.ruleId, t.accountId, t.groupId, t.messageId, t.matchedKeyword),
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
    }).onUpdate('cascade').onDelete('cascade'),
  ],
);

export const pushJobs = pgTable(
  'push_jobs',
  {
    id: serial('id').primaryKey(),
    alertEventId: integer('alert_event_id'),
    platform: text('platform').notNull(),
    channelConfigId: integer('channel_config_id').notNull(),
    ruleId: integer('rule_id'),
    targetChat: text('target_chat').notNull(),
    ruleHitIds: integer('rule_hit_ids').array().notNull().default([]),
    alertJson: text('alert_json').notNull(),
    template: text('template'),
    status: text('status').notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    nextRetryAt: integer('next_retry_at'),
    lastError: text('last_error'),
    claimedAt: integer('claimed_at'),
    sentAt: integer('sent_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    unique('uq_push_jobs_alert_rule_target').on(t.alertEventId, t.ruleId, t.targetChat),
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
  ],
);

export const activityLogs = pgTable(
  'activity_logs',
  {
    id: serial('id').primaryKey(),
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
    index('idx_activity_logs_kind_created').on(t.kind, t.createdAt),
    index('idx_activity_logs_chat_created').on(t.chatId, t.createdAt),
  ],
);
