import { useI18n, type Composer, type ComposerTranslation } from 'vue-i18n';
import { formatNumber } from '../../utils/format';
import type { AuthCodeState, OverviewTotals, PollerState, StatsRow } from './model';

function translatedLabel(
  t: ComposerTranslation,
  value: string,
  keys: Record<string, string>,
  fallback?: string,
): string {
  return keys[value] ? t(keys[value]) : (fallback ?? t('common.unknown'));
}

const EXTRA_COPY = {
  'zh-CN': {
    // Sources & actions
    sourceBackend: '后台手动',
    actChannelTest: '测试通知渠道',
    actTargetCreate: '添加推送目标',
    actTargetUpdate: '更新推送目标',
    actTargetTested: '测试目标推送',
    actWhitelistCreate: '添加白名单',
    actWhitelistUpdate: '更新白名单',
    actWhitelistDelete: '删除白名单',
    actAuthCodeRevoke: '作废授权码',
    actRuleCreate: '创建监控规则',
    actRuleUpdate: '更新监控规则',
    actRuleDelete: '删除监控规则',
    actRuleBatch: '批量操作规则',
    actRuleImport: '导入监控规则',
    actPushJobRetried: '重试推送任务',
    actCmdDelRule: '删除规则命令',
    actCmdRules: '查看规则命令',
    actCmdStatus: '查看状态命令',
    actCmdGrant: '授权命令',
    actCmdRevoke: '撤销授权命令',
    actCmdUnbind: '解绑会话命令',
    actCmdAsk: 'AI 问答命令',
    actCmdSummary: 'AI 日报命令',
    actCmdStart: '启动绑定命令',
    actCmdHelp: '帮助命令',

    // Poller health
    pollerActive: '在线',
    pollerDegraded: '降级',
    pollerOffline: '离线',
    pollerDisabled: '未启用',
    pollerUnknown: '未知',
    pollerLastBeat: '最近心跳',
    pollerFailures: '连续失败 {count} 次',
    pollerNextRetry: '下次重试',
    proxyConfigured: '已配置代理',

    // Top toolbar
    noChannelPrompt: '请先在「通知渠道」添加 Bot',

    // Setup guide
    setupTitle: '快速配置向导',
    setupSubtitle: '完成以下 4 步即可开始接收微博群聊实时告警',
    setupProgress: '已完成 {done}/{total}',
    setupExpand: '展开向导',
    setupCollapse: '收起',
    step1Title: '添加并测试 Bot',
    step1Desc: '填写 Bot Token（必要时配置代理）并验证连通性',
    step1Action: '添加 Bot',
    step1ActionAlt: '去渠道页',
    step2Title: '生成授权码并绑定',
    step2Desc: '生成授权码后在 Telegram 发送 /bind 或点击深链绑定',
    step2Action: '生成授权码',
    step3Title: '验证推送目标',
    step3Desc: '添加接收告警的私聊/群组/频道并发送测试消息',
    step3Action: '添加目标',
    step4Title: '创建监控规则',
    step4Desc: '配置关键词、消息来源与投递路由',
    step4Action: '创建规则',

    // Channel modal
    networkProxySection: '网络与代理设置',
    proxyType: '代理类型',
    proxyNone: '无代理',
    proxyHost: '代理主机',
    proxyHostPlaceholder: '例如 127.0.0.1 或 proxy.internal',
    proxyPort: '代理端口',
    proxyPortPlaceholder: '例如 7890 或 1080',
    proxyUsername: '代理用户名（可选）',
    proxyPassword: '代理密码（可选）',
    proxyPasswordKeep: '已配置密码（留空保持不变）',
    proxyHostRequired: '启用代理时必须填写代理主机和有效端口（1-65535）',
    defaultTargetAuto: '不指定（手动或自动绑定）',
    defaultTargetCustom: '自定义会话 ID…',
    defaultTargetCustomPlaceholder: '输入私聊数字 chat ID',

    // Target modal & section
    targetTextareaPlaceholder: '@用户名 / t.me/... / 数字会话 ID（支持多行粘贴）',
    targetParsePreviewBtn: '解析预览',
    targetParsing: '正在解析…',
    targetParseEmpty: '未识别到有效推送目标，请检查输入格式后重试',
    targetParseSummary: '已识别 {valid} 个有效目标（共 {total} 行）',
    targetKindUsername: '用户名',
    targetKindNumeric: '数字 ID',
    targetKindInvite: '邀请链接',
    targetKindUnknown: '无法识别',
    targetTestPush: '测试推送',
    targetTesting: '发送中…',
    targetTestOk: '测试消息已发送',
    targetTestOkWithId: '测试消息已发送（消息 #{id}）',
    targetTestFailed: '推送测试失败',
    targetRename: '重命名',
    targetDisplayNamePlaceholder: '输入显示名称',
    save: '保存',
    cancel: '取消',

    // Auth codes & whitelist
    codeStatusActive: '有效',
    codeStatusExpired: '已过期/已作废',
    codeStatusExhausted: '已用尽',
    showInactiveCodes: '显示已失效授权码（{count}）',
    allCodesInactiveHint: '当前没有有效授权码，可勾选上方查看历史记录或生成新的授权码。',
    copyCode: '复制授权码',
    copyBindCmd: '复制 /bind 命令',
    copyDeepLink: '复制绑定链接',
    openTelegramBind: '打开 Telegram 绑定',
    copied: '已复制',
    pickExistingTarget: '从已有目标快速填入（可选）',
    pickExistingTargetPlaceholder: '— 选择已有推送目标 —',
    closeOverview: '关闭概览',
    recentPushesTitle: '最近推送记录',
    recentLogsTitle: '最近活动日志',
    noPushesForGrant: '暂无最近推送记录',
    noLogsForGrant: '暂无最近活动日志',

    // Rule modal & section
    ruleSearchPlaceholder: '搜索规则名、关键词、目标会话或 msgtype:红包…',
    ruleSearchMsgTypeBtn: 'msgtype:',
    ruleSearchSyntaxHint: '输入 msgtype: 可筛选指定消息类型的规则',
    ruleStatusAll: '全部状态',
    ruleStatusEnabled: '仅已启用',
    ruleStatusDisabled: '仅已停用',
    selectAll: '全选',
    ruleNoMatch: '没有符合筛选条件的规则。',
    ruleHitsBtn: '命中记录',
    ruleHitsTitle: '命中记录',
    ruleHitsEmpty: '该规则暂无命中记录。',
    ruleHitsLoading: '正在加载命中记录…',
    ruleHitsGroup: '来源群组',
    ruleHitsMessage: '消息 ID',
    ingestCommonGroup: '常用（实时 + 轮询）',
    ingestHistoryGroup: '历史补爬 / Web 同步',
    ingestHistorySelected: '已选 {count} 项',
    templateVarsLabel: '点击插入变量：',
    insertDefaultTemplate: '填入默认模板',
    templatePreviewTitle: '效果预览（示例消息）',
    regexInvalidError: '正则表达式语法无效：{pattern}',
    quietHoursPairError: '静默开始时间与静默结束时间必须成对填写',
    pickerSearchAccounts: '搜索账号名称或 ID…',
    pickerSearchGroups: '搜索群组名称或 ID…',
    pickerAllSelected: '不限（匹配全部）',
    pickerAddCustomId: '手动添加 ID',
    pickerAddBtn: '加入',
    pickerNoOptions: '暂无匹配项',
    pickerLoadingGroups: '正在加载群组列表…',

    // Stats & Push jobs
    statsTabOverview: '统计总览',
    statsTabPushJobs: '推送任务队列',
    statsDescription: '查看告警命中、投递成功率、失败诊断与活动日志。',
    range24h: '近 24 小时',
    range7d: '近 7 天',
    range30d: '近 30 天',
    rangeAll: '全部时间',
    jobStatusAll: '全部状态',
    jobStatusQueued: '待发送',
    jobStatusSent: '已发送',
    jobStatusFailed: '失败',
    jobStatusDead: '死信',
    jobRetry: '重试',
    jobRetrying: '重试中…',
    jobRetriedOk: '任务 #{id} 已重新加入推送队列',
    jobAttempts: '尝试 {count} 次',
    noPushJobs: '当前条件下暂无推送任务。',
  },
  en: {
    sourceBackend: 'Admin manual',
    actChannelTest: 'Test channel',
    actTargetCreate: 'Create target',
    actTargetUpdate: 'Update target',
    actTargetTested: 'Test target push',
    actWhitelistCreate: 'Add whitelist grant',
    actWhitelistUpdate: 'Update whitelist grant',
    actWhitelistDelete: 'Delete whitelist grant',
    actAuthCodeRevoke: 'Revoke auth code',
    actRuleCreate: 'Create rule',
    actRuleUpdate: 'Update rule',
    actRuleDelete: 'Delete rule',
    actRuleBatch: 'Batch update rules',
    actRuleImport: 'Import rules',
    actPushJobRetried: 'Retry push job',
    actCmdDelRule: 'Command /delrule',
    actCmdRules: 'Command /rules',
    actCmdStatus: 'Command /status',
    actCmdGrant: 'Command /grant',
    actCmdRevoke: 'Command /revoke',
    actCmdUnbind: 'Command /unbind',
    actCmdAsk: 'Command /ask',
    actCmdSummary: 'Command /summary',
    actCmdStart: 'Command /start',
    actCmdHelp: 'Command /help',

    pollerActive: 'Online',
    pollerDegraded: 'Degraded',
    pollerOffline: 'Offline',
    pollerDisabled: 'Disabled',
    pollerUnknown: 'Unknown',
    pollerLastBeat: 'Last heartbeat',
    pollerFailures: '{count} consecutive failures',
    pollerNextRetry: 'Next retry',
    proxyConfigured: 'Proxy configured',

    noChannelPrompt: 'Add a Bot in Channels first',

    setupTitle: 'Quick Setup Guide',
    setupSubtitle: 'Complete these 4 steps to start receiving real-time Weibo group alerts',
    setupProgress: '{done}/{total} done',
    setupExpand: 'Show guide',
    setupCollapse: 'Collapse',
    step1Title: 'Add & test Bot',
    step1Desc: 'Configure Bot Token (and proxy if needed) and verify connectivity',
    step1Action: 'Add Bot',
    step1ActionAlt: 'Open Channels',
    step2Title: 'Generate code & bind',
    step2Desc: 'Generate an auth code and run /bind or use the deep link in Telegram',
    step2Action: 'Generate code',
    step3Title: 'Verify push target',
    step3Desc: 'Add a private chat, group, or channel and send a test push',
    step3Action: 'Add target',
    step4Title: 'Create monitor rule',
    step4Desc: 'Set keywords, ingest sources, and delivery routes',
    step4Action: 'Create rule',

    networkProxySection: 'Network & Proxy Settings',
    proxyType: 'Proxy type',
    proxyNone: 'No proxy',
    proxyHost: 'Proxy host',
    proxyHostPlaceholder: 'e.g. 127.0.0.1 or proxy.internal',
    proxyPort: 'Proxy port',
    proxyPortPlaceholder: 'e.g. 7890 or 1080',
    proxyUsername: 'Proxy username (optional)',
    proxyPassword: 'Proxy password (optional)',
    proxyPasswordKeep: 'Password saved (leave blank to keep)',
    proxyHostRequired: 'Proxy host and valid port (1-65535) are required when proxy is enabled',
    defaultTargetAuto: 'None (manual or auto-bound)',
    defaultTargetCustom: 'Custom chat ID…',
    defaultTargetCustomPlaceholder: 'Enter private numeric chat ID',

    targetTextareaPlaceholder: '@username / t.me/... / numeric chat ID (supports multi-line paste)',
    targetParsePreviewBtn: 'Parse preview',
    targetParsing: 'Parsing…',
    targetParseEmpty: 'No valid push targets were recognized. Check the input and try again.',
    targetParseSummary: 'Recognized {valid} valid target(s) from {total} line(s)',
    targetKindUsername: 'Username',
    targetKindNumeric: 'Numeric ID',
    targetKindInvite: 'Invite link',
    targetKindUnknown: 'Unrecognized',
    targetTestPush: 'Test push',
    targetTesting: 'Sending…',
    targetTestOk: 'Test message sent',
    targetTestOkWithId: 'Test message sent (msg #{id})',
    targetTestFailed: 'Test push failed',
    targetRename: 'Rename',
    targetDisplayNamePlaceholder: 'Enter display name',
    save: 'Save',
    cancel: 'Cancel',

    codeStatusActive: 'Active',
    codeStatusExpired: 'Expired / Revoked',
    codeStatusExhausted: 'Exhausted',
    showInactiveCodes: 'Show inactive codes ({count})',
    allCodesInactiveHint: 'No active auth codes. Toggle above to view inactive ones or generate a new code.',
    copyCode: 'Copy code',
    copyBindCmd: 'Copy /bind command',
    copyDeepLink: 'Copy bind link',
    openTelegramBind: 'Open Telegram to bind',
    copied: 'Copied',
    pickExistingTarget: 'Pick from existing targets (optional)',
    pickExistingTargetPlaceholder: '— Select an existing target —',
    closeOverview: 'Close',
    recentPushesTitle: 'Recent pushes',
    recentLogsTitle: 'Recent activity logs',
    noPushesForGrant: 'No recent pushes',
    noLogsForGrant: 'No recent activity logs',

    ruleSearchPlaceholder: 'Search rule name, keyword, target, or msgtype:red_envelope…',
    ruleSearchMsgTypeBtn: 'msgtype:',
    ruleSearchSyntaxHint: 'Type msgtype: to filter rules by message type',
    ruleStatusAll: 'All statuses',
    ruleStatusEnabled: 'Enabled only',
    ruleStatusDisabled: 'Disabled only',
    selectAll: 'Select all',
    ruleNoMatch: 'No rules match the current filter.',
    ruleHitsBtn: 'Hit history',
    ruleHitsTitle: 'Hit history',
    ruleHitsEmpty: 'No recorded hits for this rule yet.',
    ruleHitsLoading: 'Loading hits…',
    ruleHitsGroup: 'Source group',
    ruleHitsMessage: 'Message ID',
    ingestCommonGroup: 'Common (Realtime + Polling)',
    ingestHistoryGroup: 'History backfill / Web sync',
    ingestHistorySelected: '{count} selected',
    templateVarsLabel: 'Insert variable:',
    insertDefaultTemplate: 'Insert default template',
    templatePreviewTitle: 'Live preview (sample message)',
    regexInvalidError: 'Invalid regular expression: {pattern}',
    quietHoursPairError: 'Quiet hours start and end must both be set together',
    pickerSearchAccounts: 'Search account name or ID…',
    pickerSearchGroups: 'Search group name or ID…',
    pickerAllSelected: 'All (no filter)',
    pickerAddCustomId: 'Add custom ID',
    pickerAddBtn: 'Add',
    pickerNoOptions: 'No matching items',
    pickerLoadingGroups: 'Loading groups…',

    statsTabOverview: 'Overview',
    statsTabPushJobs: 'Push jobs',
    statsDescription: 'Monitor rule hits, delivery success rate, push queue failures, and activity logs.',
    range24h: 'Last 24h',
    range7d: 'Last 7d',
    range30d: 'Last 30d',
    rangeAll: 'All time',
    jobStatusAll: 'All statuses',
    jobStatusQueued: 'Queued',
    jobStatusSent: 'Sent',
    jobStatusFailed: 'Failed',
    jobStatusDead: 'Dead',
    jobRetry: 'Retry',
    jobRetrying: 'Retrying…',
    jobRetriedOk: 'Job #{id} re-queued for delivery',
    jobAttempts: '{count} attempt(s)',
    noPushJobs: 'No push jobs match the current filter.',
  },
} as const;

type NotifyCopyKey = keyof (typeof EXTRA_COPY)['zh-CN'];

const ACCESS_LEVEL_KEYS: Record<string, string> = {
  viewer: 'admin.ui.telegram.phase1.levelViewer',
  admin: 'admin.ui.telegram.phase1.levelAdmin',
  owner: 'admin.ui.telegram.phase1.levelOwner',
};

const ACTIVITY_ACTION_I18N_KEYS: Record<string, string> = {
  'channel.create': 'admin.ui.telegram.phase1.activityChannelCreate',
  'channel.update': 'admin.ui.telegram.phase1.activityChannelUpdate',
  'channel.delete': 'admin.ui.telegram.phase1.activityChannelDelete',
  'target.upsert': 'admin.ui.telegram.phase1.activityTargetUpsert',
  'target.delete': 'admin.ui.telegram.phase1.activityTargetDelete',
  'auth.code.create': 'admin.ui.telegram.phase1.activityAuthCodeCreate',
  bind: 'admin.ui.telegram.phase1.activityBind',
  addrule: 'admin.ui.telegram.phase1.activityAddRule',
};

const ACTIVITY_ACTION_EXTRA_KEYS: Record<string, NotifyCopyKey> = {
  'channel.test': 'actChannelTest',
  channel_tested: 'actChannelTest',
  'target.create': 'actTargetCreate',
  'target.update': 'actTargetUpdate',
  'target.test': 'actTargetTested',
  target_tested: 'actTargetTested',
  'whitelist.create': 'actWhitelistCreate',
  'whitelist.update': 'actWhitelistUpdate',
  'whitelist.delete': 'actWhitelistDelete',
  'auth.code.revoke': 'actAuthCodeRevoke',
  'rule.create': 'actRuleCreate',
  'rule.update': 'actRuleUpdate',
  'rule.delete': 'actRuleDelete',
  'rule.batch': 'actRuleBatch',
  'rule.import': 'actRuleImport',
  push_job_retried: 'actPushJobRetried',
  'push.job.retry': 'actPushJobRetried',
  delrule: 'actCmdDelRule',
  rules: 'actCmdRules',
  status: 'actCmdStatus',
  grant: 'actCmdGrant',
  revoke: 'actCmdRevoke',
  unbind: 'actCmdUnbind',
  ask: 'actCmdAsk',
  summary: 'actCmdSummary',
  start: 'actCmdStart',
  help: 'actCmdHelp',
};

const ACTIVITY_KIND_KEYS: Record<string, string> = {
  command: 'admin.ui.telegram.phase1.activityKindCommand',
  config: 'admin.ui.telegram.phase1.activityKindConfig',
  auth: 'admin.ui.telegram.phase1.activityKindAuth',
};

const CHAT_TYPE_KEYS: Record<string, string> = {
  user: 'admin.ui.telegram.phase1.grantKindPrivate',
  private: 'admin.ui.telegram.phase1.grantKindPrivate',
  group: 'admin.ui.telegram.phase1.grantKindGroup',
  channel: 'admin.ui.telegram.phase1.grantKindChannel',
};

const ENTITY_SOURCE_KEYS: Record<string, string> = {
  manual: 'admin.ui.telegram.phase1.sourceManual',
  bot: 'admin.ui.telegram.phase1.sourceBot',
  import: 'admin.ui.telegram.phase1.sourceImport',
  system: 'admin.ui.telegram.phase1.sourceSystem',
};

const INGEST_SOURCE_KEYS: Record<string, string> = {
  realtime: 'admin.ui.telegram.phase1.ingestRealtime',
  'latest-poll': 'admin.ui.telegram.phase1.ingestLatestPoll',
  startup: 'admin.ui.telegram.phase1.ingestStartup',
  catchup: 'admin.ui.telegram.phase1.ingestCatchup',
  backfill: 'admin.ui.telegram.phase1.ingestBackfill',
  'manual-history': 'admin.ui.telegram.phase1.ingestManualHistory',
  'viewer-sync': 'admin.ui.telegram.phase1.ingestViewerSync',
  'viewer-older': 'admin.ui.telegram.phase1.ingestViewerOlder',
};

const MATCH_TYPE_KEYS: Record<string, string> = {
  contains: 'admin.ui.telegram.phase1.matchContains',
  exact: 'admin.ui.telegram.phase1.matchExact',
  regex: 'admin.ui.telegram.phase1.matchRegex',
};

const MESSAGE_TYPE_KEYS: Record<string, string> = {
  red_envelope: 'admin.ui.telegram.phase1.messageTypes.red_envelope',
  image: 'admin.ui.telegram.phase1.messageTypes.image',
  video: 'admin.ui.telegram.phase1.messageTypes.video',
  file: 'admin.ui.telegram.phase1.messageTypes.file',
  audio: 'admin.ui.telegram.phase1.messageTypes.audio',
  link: 'admin.ui.telegram.phase1.messageTypes.link',
  weibo_status: 'admin.ui.telegram.phase1.messageTypes.weibo_status',
  emoticon: 'admin.ui.telegram.phase1.messageTypes.emoticon',
  text: 'admin.ui.telegram.phase1.messageTypes.text',
  system: 'admin.ui.telegram.phase1.messageTypes.system',
  recall: 'admin.ui.telegram.phase1.messageTypes.recall',
};

const PLATFORM_KEYS: Record<string, string> = {
  telegram: 'admin.ui.telegram.phase1.platformTelegram',
  discord: 'admin.ui.telegram.phase1.platformDiscord',
};

const POLLER_STATE_KEYS: Record<PollerState, NotifyCopyKey> = {
  active: 'pollerActive',
  degraded: 'pollerDegraded',
  offline: 'pollerOffline',
  disabled: 'pollerDisabled',
  unknown: 'pollerUnknown',
};

const PUSH_STATUS_KEYS: Record<string, string> = {
  sent: 'admin.ui.telegram.phase1.pushStatusSent',
  failed: 'admin.ui.telegram.phase1.pushStatusFailed',
  dead: 'admin.ui.telegram.phase1.pushStatusDead',
  queued: 'admin.ui.telegram.phase1.pushStatusQueued',
  sending: 'admin.ui.telegram.phase1.pushStatusSending',
  delivering: 'admin.ui.telegram.phase1.pushStatusSending',
  cancelled: 'admin.ui.telegram.phase1.pushStatusCancelled',
};

function formatNotifyCopy(
  localeValue: string,
  key: NotifyCopyKey,
  params?: Record<string, string | number>,
): string {
  const dict = localeValue === 'en' ? EXTRA_COPY.en : EXTRA_COPY['zh-CN'];
  let text: string = dict[key];
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}

export function useNotifyCopy(): {
  copy: (key: NotifyCopyKey, params?: Record<string, string | number>) => string;
} {
  const { locale }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
  const copy = (key: NotifyCopyKey, params?: Record<string, string | number>): string =>
    formatNotifyCopy(String(locale.value), key, params);
  return { copy };
}

interface NotificationLabels {
  accessLevel: (value: string) => string;
  activityAction: (value: string) => string;
  activityKind: (value: string) => string;
  authCodeStatus: (value: AuthCodeState) => string;
  chatType: (value: string) => string;
  entitySource: (value: string) => string;
  ingestSource: (value: string) => string;
  matchType: (value: string) => string;
  messageType: (value: string) => string;
  platform: (value: string) => string;
  pollerState: (value: PollerState) => string;
  pushStatus: (value: string) => string;
}

/** Localized labels shared by the independently rendered notification sections. */
export function createNotificationLabels(
  t: ComposerTranslation,
  localeGetter: () => string = () => 'zh-CN',
): NotificationLabels {
  const extra = (key: NotifyCopyKey): string => formatNotifyCopy(localeGetter(), key);

  return {
    accessLevel: (value: string): string => translatedLabel(t, value, ACCESS_LEVEL_KEYS, value),
    activityAction: (value: string): string => {
      if (ACTIVITY_ACTION_I18N_KEYS[value]) return t(ACTIVITY_ACTION_I18N_KEYS[value]);
      if (ACTIVITY_ACTION_EXTRA_KEYS[value]) return extra(ACTIVITY_ACTION_EXTRA_KEYS[value]);
      return value || t('common.unknown');
    },
    activityKind: (value: string): string =>
      translatedLabel(t, value, ACTIVITY_KIND_KEYS, value || t('common.unknown')),
    authCodeStatus: (value: AuthCodeState): string => {
      if (value === 'active') return extra('codeStatusActive');
      if (value === 'exhausted') return extra('codeStatusExhausted');
      return extra('codeStatusExpired');
    },
    chatType: (value: string): string => translatedLabel(t, value, CHAT_TYPE_KEYS),
    entitySource: (value: string): string => {
      if (value === 'backend') return extra('sourceBackend');
      return translatedLabel(t, value, ENTITY_SOURCE_KEYS);
    },
    ingestSource: (value: string): string => translatedLabel(t, value, INGEST_SOURCE_KEYS, value),
    matchType: (value: string): string => translatedLabel(t, value, MATCH_TYPE_KEYS, value),
    messageType: (value: string): string => translatedLabel(t, value, MESSAGE_TYPE_KEYS, value),
    platform: (value: string): string => translatedLabel(t, value, PLATFORM_KEYS),
    pollerState: (value: PollerState): string => extra(POLLER_STATE_KEYS[value]),
    pushStatus: (value: string): string => translatedLabel(t, value, PUSH_STATUS_KEYS),
  };
}

export function formatStatsRatio(row: OverviewTotals): string {
  return `${formatNumber(row.hitCount)}/${formatNumber(row.pushCount)}`;
}

export function statsLabel(row: StatsRow, fallback: string): string {
  return row.displayName || row.ruleName || row.keyword || row.chatId || fallback;
}
