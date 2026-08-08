<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import ModalDialog from '../ModalDialog.vue';
import { localizedError } from '../../utils/api';
import * as notifyApi from '../../api/notify';
import { formatNumber, formatPercent, formatTime } from '../../utils/format';
import type { AppLocale } from '../../i18n';
import type {
  IngestSource,
  PermissionLevel,
  RuleImportRow,
  RuleInput,
  RuleMatchType,
} from '../../api/notify';
import {
  grantChatLabel,
  grantScopeLabel,
  type AuthCodeRow,
  type ChannelOverviewRow,
  type ChannelRow,
  type GrantRow,
  type ImportPreviewRow,
  type LogRow,
  type OverviewTotals,
  type Platform,
  type RuleRow,
  type SectionId,
  type StatsRow,
  type TargetRow,
} from './model';

const { t, locale } = useI18n({ useScope: 'global' });
const sections: Array<{ id: SectionId; labelKey: string }> = [
  { id: 'channels', labelKey: 'admin.ui.telegram.phase1.sections.channels' },
  { id: 'targets', labelKey: 'admin.ui.telegram.phase1.sections.targets' },
  { id: 'whitelist', labelKey: 'admin.ui.telegram.phase1.sections.whitelist' },
  { id: 'rules', labelKey: 'admin.ui.telegram.phase1.sections.rules' },
  { id: 'stats', labelKey: 'admin.ui.telegram.phase1.sections.stats' },
];

const activeSection = ref<SectionId>('channels');
const selectedPlatform = ref<Platform>('telegram');
const selectedChannelId = ref<number>(0);
const telegramChannels = ref<ChannelRow[]>([]);
const discordChannels = ref<ChannelRow[]>([]);
const targets = ref<TargetRow[]>([]);
const allTargets = ref<TargetRow[]>([]);
const grants = ref<GrantRow[]>([]);
const rules = ref<RuleRow[]>([]);
const authCodes = ref<AuthCodeRow[]>([]);
const logs = ref<LogRow[]>([]);
const loading = ref(false);
const busy = ref(false);
const feedback = ref('');
const feedbackTone = ref<'error' | 'ok'>('error');

const channelModalOpen = ref(false);
const editingChannelId = ref<number | null>(null);
const channelLabel = ref('');
const channelToken = ref('');
const channelApplicationId = ref('');
const channelApiBase = ref('');
const channelDefaultTarget = ref('');
const channelRemarks = ref('');
const channelLocale = ref<AppLocale>(locale.value as AppLocale);
const channelTestState = ref<Record<string, { message: string; tone: 'pending' | 'ok' | 'error' }>>({});

const targetModalOpen = ref(false);
const targetInput = ref('');
const grantModalOpen = ref(false);
const authCodeModalOpen = ref(false);
const grantChatId = ref('');
const grantUserId = ref('');
const grantLevel = ref<PermissionLevel>('viewer');
const authLevel = ref<PermissionLevel>('admin');
const authMaxUses = ref(1);
const authExpiresHours = ref(24);
const authNote = ref('');
const authCode = ref('');

const ruleModalOpen = ref(false);
const importModalOpen = ref(false);
const editingRuleId = ref<number | null>(null);
const ruleTargetIds = ref<number[]>([]);
const ruleName = ref('');
const ruleKeywords = ref('');
const ruleMatchType = ref<RuleMatchType>('contains');
const ruleAccounts = ref('');
const ruleGroups = ref('');
const ruleSenderUids = ref('');
const ruleSenderNames = ref('');
const ruleIngestSources = ref<IngestSource[]>(['realtime', 'latest-poll']);
interface DestinationSettings {
  template: string;
  throttleSec: string;
  silentFrom: string;
  silentTo: string;
  maxPerHour: string;
  enabled: boolean;
}
const ruleDestinationSettings = ref<Record<number, DestinationSettings>>({});
const selectedRuleIds = ref<number[]>([]);
const importInput = ref('');
const importPreview = ref<ImportPreviewRow[]>([]);

const ingestSourceOptions = [
  { value: 'realtime', labelKey: 'admin.ui.telegram.phase1.ingestRealtime' },
  { value: 'latest-poll', labelKey: 'admin.ui.telegram.phase1.ingestLatestPoll' },
  { value: 'startup', labelKey: 'admin.ui.telegram.phase1.ingestStartup' },
  { value: 'catchup', labelKey: 'admin.ui.telegram.phase1.ingestCatchup' },
  { value: 'backfill', labelKey: 'admin.ui.telegram.phase1.ingestBackfill' },
  { value: 'manual-history', labelKey: 'admin.ui.telegram.phase1.ingestManualHistory' },
  { value: 'viewer-sync', labelKey: 'admin.ui.telegram.phase1.ingestViewerSync' },
  { value: 'viewer-older', labelKey: 'admin.ui.telegram.phase1.ingestViewerOlder' },
];

const overviewTotals = ref<OverviewTotals>({ pushCount: 0, hitCount: 0, sentCount: 0, failedCount: 0, successRate: 1 });
const channelOverview = ref<ChannelOverviewRow[]>([]);
const chatStats = ref<StatsRow[]>([]);
const ruleStats = ref<StatsRow[]>([]);
const keywordStats = ref<StatsRow[]>([]);
const failures = ref<Array<{ id: number; targetChat: string; status: string; lastError: string; updatedAt: number }>>([]);
const whitelistOverview = ref<{ grant?: GrantRow; rules?: RuleRow[]; pushes?: Array<{ id: number; status: string; targetChat: string; createdAt: number }>; logs?: LogRow[] } | null>(null);
const visibleFailures = computed(() => failures.value.slice(0, 30));
const visibleLogs = computed(() => logs.value.slice(0, 30));

// A rule needs at least one match condition (keyword or sender filter);
// the backend rejects condition-less rules, so block them client-side too.
const ruleHasCondition = computed(() =>
  normalizeList(ruleKeywords.value).length > 0
  || normalizeList(ruleSenderUids.value).length > 0
  || normalizeList(ruleSenderNames.value).length > 0);
const ruleHasDestinations = computed(() => ruleTargetIds.value.length > 0);
const selectedRuleTargets = computed(() => allTargets.value.filter((target) => ruleTargetIds.value.includes(target.id)));

const currentChannels = computed(() => selectedPlatform.value === 'telegram' ? telegramChannels.value : discordChannels.value);
const selectedChannel = computed(() => currentChannels.value.find((row) => row.id === selectedChannelId.value) ?? currentChannels.value[0] ?? null);

function channelLabelForTarget(target: TargetRow): string {
  return currentChannels.value.find((channel) => channel.id === target.channelConfigId)?.label
    || `Bot #${target.channelConfigId}`;
}

function targetLabel(target: TargetRow): string {
  const chat = target.displayName ? `${target.displayName} (${target.chatId})` : target.chatId;
  return `${channelLabelForTarget(target)} → ${chat}`;
}

function destinationLabel(destination: RuleRow['destinations'][number]): string {
  const target = allTargets.value.find((entry) => entry.id === destination.targetId);
  if (target) return targetLabel(target);
  const channel = currentChannels.value.find((entry) => entry.id === destination.channelConfigId);
  return `${channel?.label || `Bot #${destination.channelConfigId}`} → ${destination.targetChat}`;
}

function emptyDestinationSettings(): DestinationSettings {
  return { template: '', throttleSec: '', silentFrom: '', silentTo: '', maxPerHour: '', enabled: true };
}

function ensureDestinationSettings(targetId: number): DestinationSettings {
  if (!ruleDestinationSettings.value[targetId]) {
    ruleDestinationSettings.value[targetId] = emptyDestinationSettings();
  }
  return ruleDestinationSettings.value[targetId];
}

watch(ruleTargetIds, (targetIds) => {
  for (const targetId of targetIds) ensureDestinationSettings(targetId);
}, { deep: true });

// Grants added manually lack a display name; push targets for the same chat
// often have one (backfilled from the platform), so reuse it for display.
const targetNameByChatId = computed(() => {
  const map = new Map<string, string>();
  for (const target of targets.value) {
    if (target.displayName) map.set(target.chatId, target.displayName);
  }
  return map;
});

function grantChatDisplay(grant: GrantRow): string {
  return grantChatLabel(grant, targetNameByChatId.value.get(grant.chatId));
}

/** Run a mutation: busy-gate the UI, surface failure in the feedback line. */
async function run(action: () => Promise<void>, success = ''): Promise<boolean> {
  busy.value = true;
  try {
    await action();
    feedback.value = success;
    feedbackTone.value = 'ok';
    return true;
  } catch (error) {
    feedback.value = localizedError(error);
    feedbackTone.value = 'error';
    return false;
  } finally {
    busy.value = false;
  }
}

function normalizeList(raw: string): string[] {
  return raw.split(/[\n,]/).map((item) => item.trim()).filter(Boolean);
}

function formatStatsRatio(row: OverviewTotals): string {
  return `${formatNumber(row.hitCount)}/${formatNumber(row.pushCount)}`;
}

function statsLabel(row: StatsRow, fallback: string): string {
  return row.displayName || row.ruleName || row.keyword || row.chatId || fallback;
}

function ingestSourceLabel(value: string): string {
  const option = ingestSourceOptions.find((row) => row.value === value);
  return option ? t(option.labelKey) : value;
}

function chatTypeLabel(value: string): string {
  const keys: Record<string, string> = {
    private: 'admin.ui.telegram.phase1.grantKindPrivate',
    group: 'admin.ui.telegram.phase1.grantKindGroup',
    channel: 'admin.ui.telegram.phase1.grantKindChannel',
  };
  return keys[value] ? t(keys[value]) : t('common.unknown');
}

function entitySourceLabel(value: string): string {
  const keys: Record<string, string> = {
    manual: 'admin.ui.telegram.phase1.sourceManual',
    bot: 'admin.ui.telegram.phase1.sourceBot',
    import: 'admin.ui.telegram.phase1.sourceImport',
    system: 'admin.ui.telegram.phase1.sourceSystem',
  };
  return keys[value] ? t(keys[value]) : t('common.unknown');
}

function platformLabel(value: string): string {
  const keys: Record<string, string> = {
    telegram: 'admin.ui.telegram.phase1.platformTelegram',
    discord: 'admin.ui.telegram.phase1.platformDiscord',
  };
  return keys[value] ? t(keys[value]) : t('common.unknown');
}

function pushStatusLabel(value: string): string {
  const keys: Record<string, string> = {
    sent: 'admin.ui.telegram.phase1.pushStatusSent',
    failed: 'admin.ui.telegram.phase1.pushStatusFailed',
    dead: 'admin.ui.telegram.phase1.pushStatusDead',
    queued: 'admin.ui.telegram.phase1.pushStatusQueued',
    sending: 'admin.ui.telegram.phase1.pushStatusSending',
    cancelled: 'admin.ui.telegram.phase1.pushStatusCancelled',
  };
  return keys[value] ? t(keys[value]) : t('common.unknown');
}

function activityKindLabel(value: string): string {
  const keys: Record<string, string> = {
    command: 'admin.ui.telegram.phase1.activityKindCommand',
    config: 'admin.ui.telegram.phase1.activityKindConfig',
    auth: 'admin.ui.telegram.phase1.activityKindAuth',
  };
  return keys[value] ? t(keys[value]) : t('common.unknown');
}

function activityActionLabel(value: string): string {
  const keys: Record<string, string> = {
    'channel.create': 'admin.ui.telegram.phase1.activityChannelCreate',
    'channel.update': 'admin.ui.telegram.phase1.activityChannelUpdate',
    'channel.delete': 'admin.ui.telegram.phase1.activityChannelDelete',
    'target.upsert': 'admin.ui.telegram.phase1.activityTargetUpsert',
    'target.delete': 'admin.ui.telegram.phase1.activityTargetDelete',
    'auth.code.create': 'admin.ui.telegram.phase1.activityAuthCodeCreate',
    bind: 'admin.ui.telegram.phase1.activityBind',
    addrule: 'admin.ui.telegram.phase1.activityAddRule',
  };
  return keys[value] ? t(keys[value]) : t('common.unknown');
}

function accessLevelLabel(value: string): string {
  const keys: Record<string, string> = {
    viewer: 'admin.ui.telegram.phase1.levelViewer',
    admin: 'admin.ui.telegram.phase1.levelAdmin',
    owner: 'admin.ui.telegram.phase1.levelOwner',
  };
  return keys[value] ? t(keys[value]) : value;
}

function matchTypeLabel(value: string): string {
  const keys: Record<string, string> = {
    contains: 'admin.ui.telegram.phase1.matchContains',
    exact: 'admin.ui.telegram.phase1.matchExact',
    regex: 'admin.ui.telegram.phase1.matchRegex',
  };
  return keys[value] ? t(keys[value]) : value;
}

function resetChannelForm(): void {
  editingChannelId.value = null;
  channelLabel.value = '';
  channelToken.value = '';
  channelApplicationId.value = '';
  channelApiBase.value = '';
  channelDefaultTarget.value = '';
  channelRemarks.value = '';
  channelLocale.value = locale.value as AppLocale;
}

function openCreateChannel(): void {
  resetChannelForm();
  channelModalOpen.value = true;
}

function closeChannelModal(): void {
  channelModalOpen.value = false;
  resetChannelForm();
}

function resetRuleForm(): void {
  editingRuleId.value = null;
  ruleTargetIds.value = [];
  ruleName.value = '';
  ruleKeywords.value = '';
  ruleMatchType.value = 'contains';
  ruleDestinationSettings.value = {};
  ruleAccounts.value = '';
  ruleGroups.value = '';
  ruleSenderUids.value = '';
  ruleSenderNames.value = '';
  ruleIngestSources.value = ['realtime', 'latest-poll'];
}

function openCreateRule(): void {
  resetRuleForm();
  const defaultTarget = targets.value.find((target) => target.enabled === 1)
    ?? allTargets.value.find((target) => target.enabled === 1);
  if (defaultTarget) ruleTargetIds.value = [defaultTarget.id];
  ruleModalOpen.value = true;
}

function closeRuleModal(): void {
  ruleModalOpen.value = false;
  resetRuleForm();
}

function openImportModal(): void {
  importModalOpen.value = true;
}

function closeImportModal(): void {
  importModalOpen.value = false;
}

function openTargetModal(): void {
  targetModalOpen.value = true;
}

function closeTargetModal(): void {
  targetModalOpen.value = false;
}

function openGrantModal(): void {
  grantModalOpen.value = true;
}

function closeGrantModal(): void {
  grantModalOpen.value = false;
}

function openAuthCodeModal(): void {
  authCodeModalOpen.value = true;
}

function closeAuthCodeModal(): void {
  authCodeModalOpen.value = false;
}

function rulePayload(): RuleInput {
  return {
    platform: selectedPlatform.value,
    destinations: ruleTargetIds.value.map((targetId) => {
      const settings = ensureDestinationSettings(targetId);
      const pushStrategy: Record<string, unknown> = {};
      if (String(settings.throttleSec).trim()) pushStrategy.throttleSec = Number(settings.throttleSec);
      if (String(settings.silentFrom).trim()) pushStrategy.silentFrom = String(settings.silentFrom).trim();
      if (String(settings.silentTo).trim()) pushStrategy.silentTo = String(settings.silentTo).trim();
      if (String(settings.maxPerHour).trim()) pushStrategy.maxPerHour = Number(settings.maxPerHour);
      return {
        targetId,
        template: settings.template,
        pushStrategy,
        enabled: settings.enabled,
      };
    }),
    name: ruleName.value.trim(),
    keywords: normalizeList(ruleKeywords.value),
    matchType: ruleMatchType.value,
    sourceAccounts: normalizeList(ruleAccounts.value),
    sourceGroups: normalizeList(ruleGroups.value),
    sourceSenderUids: normalizeList(ruleSenderUids.value),
    sourceSenderNames: normalizeList(ruleSenderNames.value),
    ingestSources: ruleIngestSources.value,
  };
}

async function loadChannels(): Promise<void> {
  const [telegramData, discordData] = await Promise.all([
    notifyApi.listChannels('telegram'),
    notifyApi.listChannels('discord'),
  ]);
  telegramChannels.value = telegramData;
  discordChannels.value = discordData;
  // Keep the <select> honest: its v-model must always match a real channel id
  // (or 0 when the list is empty), otherwise it renders blank.
  if (!currentChannels.value.some((row) => row.id === selectedChannelId.value)) {
    selectedChannelId.value = currentChannels.value[0]?.id ?? 0;
  }
}

async function loadScopedData(): Promise<void> {
  const channel = selectedChannel.value;
  if (!channel) {
    targets.value = [];
    allTargets.value = [];
    grants.value = [];
    rules.value = [];
    selectedRuleIds.value = [];
    return;
  }
  const [targetData, allTargetData, grantData, ruleData, authCodeData, logData] = await Promise.all([
    notifyApi.listTargets(selectedPlatform.value, channel.id),
    notifyApi.listAllTargets(selectedPlatform.value),
    notifyApi.listGrants(selectedPlatform.value, channel.id),
    notifyApi.listRules(selectedPlatform.value, channel.id),
    notifyApi.listAuthCodes(),
    notifyApi.listActivityLogs({ platform: selectedPlatform.value, limit: 50 }),
  ]);
  targets.value = targetData;
  allTargets.value = allTargetData;
  grants.value = grantData;
  rules.value = ruleData;
  const visibleRuleIds = new Set(rules.value.map((rule) => rule.id));
  selectedRuleIds.value = selectedRuleIds.value.filter((id) => visibleRuleIds.has(id));
  authCodes.value = authCodeData;
  logs.value = logData.filter((row) => row.platform === selectedPlatform.value && row.channelConfigId === channel.id);
}

async function loadStats(): Promise<void> {
  const channel = selectedChannel.value;
  if (!channel) return;
  const [overview, chats, rulesData, keywords, activity] = await Promise.all([
    notifyApi.getStatsOverview(selectedPlatform.value, channel.id),
    notifyApi.getStatsBuckets('chat', selectedPlatform.value, channel.id),
    notifyApi.getStatsBuckets('rule', selectedPlatform.value, channel.id),
    notifyApi.getStatsBuckets('keyword', selectedPlatform.value, channel.id),
    notifyApi.listActivityLogs({ limit: 100 }),
  ]);
  overviewTotals.value = overview.totals;
  channelOverview.value = overview.channels;
  chatStats.value = chats;
  ruleStats.value = rulesData;
  keywordStats.value = keywords;
  failures.value = overview.failures;
  logs.value = activity.filter((row) => row.platform === selectedPlatform.value && row.channelConfigId === channel.id);
}

async function guardedLoad(loader: () => Promise<void>): Promise<void> {
  loading.value = true;
  feedback.value = '';
  try {
    await loader();
  } catch (error) {
    feedback.value = localizedError(error);
    feedbackTone.value = 'error';
  } finally {
    loading.value = false;
  }
}

async function refreshAll(): Promise<void> {
  await guardedLoad(async () => {
    await loadChannels();
    await loadScopedData();
    if (activeSection.value === 'stats') await loadStats();
  });
}

async function onChannelSelected(): Promise<void> {
  whitelistOverview.value = null;
  selectedRuleIds.value = [];
  await guardedLoad(async () => {
    await loadScopedData();
    if (activeSection.value === 'stats') await loadStats();
  });
}

async function saveChannel(): Promise<void> {
  // The channel list only ever shows a masked token, so the token input starts
  // empty when editing: blank = keep the stored token (the repos ignore falsy
  // tokens on update), non-blank = replace it. Creating still requires one.
  if (!channelLabel.value.trim()) return;
  if (!editingChannelId.value && !channelToken.value.trim()) return;
  const editingId = editingChannelId.value;
  const ok = await run(async () => {
    await notifyApi.saveChannel(editingId, {
        platform: selectedPlatform.value,
        label: channelLabel.value.trim(),
        botToken: channelToken.value.trim() || undefined,
        applicationId: selectedPlatform.value === 'discord' ? channelApplicationId.value.trim() : undefined,
        apiRoot: selectedPlatform.value === 'telegram' ? channelApiBase.value.trim() : undefined,
        apiBase: selectedPlatform.value === 'discord' ? channelApiBase.value.trim() : undefined,
        defaultTarget: channelDefaultTarget.value.trim(),
        remarks: channelRemarks.value.trim(),
        locale: channelLocale.value,
    });
    await loadChannels();
    await loadScopedData();
  }, t('admin.ui.telegram.phase1.saved'));
  if (ok) {
    channelModalOpen.value = false;
    resetChannelForm();
  }
}

function editChannel(channel: ChannelRow): void {
  editingChannelId.value = channel.id;
  channelLabel.value = channel.label;
  channelToken.value = '';
  channelApplicationId.value = channel.applicationId ?? '';
  channelApiBase.value = (channel.platform === 'telegram' ? channel.apiRoot : channel.apiBase) ?? '';
  channelDefaultTarget.value = channel.defaultTarget ?? '';
  channelRemarks.value = channel.remarks ?? '';
  channelLocale.value = channel.locale ?? (locale.value as AppLocale);
}

function openEditChannel(channel: ChannelRow): void {
  editChannel(channel);
  channelModalOpen.value = true;
}

async function toggleChannel(channel: ChannelRow): Promise<void> {
  await run(async () => {
    await notifyApi.updateChannel(channel.platform, channel.id, { enabled: channel.enabled !== 1 });
    await loadChannels();
  });
}

async function deleteChannel(channel: ChannelRow): Promise<void> {
  if (!confirm(t('admin.ui.telegram.phase1.confirmDeleteChannel', { label: channel.label }))) return;
  await run(async () => {
    await notifyApi.deleteChannel(channel.platform, channel.id);
    if (editingChannelId.value === channel.id) resetChannelForm();
    if (selectedChannelId.value === channel.id) selectedChannelId.value = 0;
    await loadChannels();
    await loadScopedData();
  });
}

async function testChannel(channel: ChannelRow): Promise<void> {
  const key = `${channel.platform}:${channel.id}`;
  channelTestState.value = { ...channelTestState.value, [key]: { message: t('admin.ui.telegram.phase1.testing'), tone: 'pending' } };
  try {
    const result = await notifyApi.testChannel(channel.platform, channel.id);
    channelTestState.value = {
      ...channelTestState.value,
      [key]: { message: result.ok ? t('admin.ui.telegram.phase1.testOk') : t('admin.ui.telegram.phase1.testFailedShort'), tone: result.ok ? 'ok' : 'error' },
    };
  } catch (error) {
    channelTestState.value = { ...channelTestState.value, [key]: { message: localizedError(error), tone: 'error' } };
  }
}

async function addTargetsFromInput(): Promise<void> {
  const channel = selectedChannel.value;
  if (!channel || !targetInput.value.trim()) return;
  const ok = await run(async () => {
    const parsed = await notifyApi.parseTargets(selectedPlatform.value, normalizeList(targetInput.value));
    for (const chatId of parsed) {
      await notifyApi.createTarget({ platform: selectedPlatform.value, channelConfigId: channel.id, chatId, source: 'manual' });
    }
    await loadScopedData();
  }, t('admin.ui.telegram.phase1.saved'));
  if (ok) {
    targetModalOpen.value = false;
    targetInput.value = '';
  }
}

async function toggleTarget(target: TargetRow): Promise<void> {
  await run(async () => {
    await notifyApi.updateTarget(target.id, { enabled: target.enabled !== 1 });
    await loadScopedData();
  });
}

async function deleteTarget(target: TargetRow): Promise<void> {
  if (!confirm(t('admin.ui.telegram.phase1.confirmDeleteTarget', { chat: target.chatId }))) return;
  await run(async () => {
    await notifyApi.deleteTarget(target.id);
    await loadScopedData();
  });
}

async function addGrant(): Promise<void> {
  const channel = selectedChannel.value;
  if (!channel || !grantChatId.value.trim()) return;
  const ok = await run(async () => {
    await notifyApi.createGrant({
        platform: selectedPlatform.value,
        channelConfigId: channel.id,
        chatId: grantChatId.value.trim(),
        userId: grantUserId.value.trim(),
        level: grantLevel.value,
    });
    await loadScopedData();
  }, t('admin.ui.telegram.phase1.saved'));
  if (ok) {
    grantModalOpen.value = false;
    grantChatId.value = '';
    grantUserId.value = '';
  }
}

function isPermissionLevel(value: string): value is PermissionLevel {
  return value === 'owner' || value === 'admin' || value === 'viewer';
}

async function updateGrantLevel(grant: GrantRow, level: string): Promise<void> {
  if (!isPermissionLevel(level)) return;
  await run(async () => {
    await notifyApi.updateGrant(grant.id, { level });
    await loadScopedData();
  });
}

async function toggleGrant(grant: GrantRow): Promise<void> {
  await run(async () => {
    await notifyApi.updateGrant(grant.id, { enabled: grant.enabled !== 1 });
    await loadScopedData();
  });
}

async function deleteGrant(grant: GrantRow): Promise<void> {
  if (!confirm(t('admin.ui.telegram.phase1.confirmDeleteGrant', { chat: grantChatDisplay(grant) }))) return;
  await run(async () => {
    await notifyApi.deleteGrant(grant.id);
    await loadScopedData();
  });
}

async function showGrantOverview(grant: GrantRow): Promise<void> {
  await run(async () => {
    whitelistOverview.value = await notifyApi.getGrantOverview(grant.id);
  });
}

async function createAuthCode(): Promise<void> {
  const ok = await run(async () => {
    const result = await notifyApi.createAuthCode({
        level: authLevel.value,
        maxUses: Math.max(1, Number(authMaxUses.value || 1)),
        expiresAt: Math.floor(Date.now() / 1000) + Math.max(1, Number(authExpiresHours.value || 24)) * 3600,
        note: authNote.value,
    });
    authCode.value = result.code;
    await loadScopedData();
  });
  if (ok) authNote.value = '';
}

async function revokeAuthCode(code: AuthCodeRow): Promise<void> {
  if (!confirm(t('admin.ui.telegram.phase1.confirmRevokeCode', { id: code.id }))) return;
  await run(async () => {
    await notifyApi.revokeAuthCode(code.id);
    await loadScopedData();
  });
}

async function saveRule(): Promise<void> {
  const payload = rulePayload();
  if (!payload.destinations?.length) return;
  const ok = await run(async () => {
    await notifyApi.saveRule(editingRuleId.value, payload);
    await loadScopedData();
  }, t('admin.ui.telegram.phase1.saved'));
  if (ok) {
    ruleModalOpen.value = false;
    resetRuleForm();
  }
}

function editRule(rule: RuleRow): void {
  editingRuleId.value = rule.id;
  ruleTargetIds.value = rule.destinations.map((destination) => destination.targetId);
  ruleName.value = rule.name;
  ruleKeywords.value = rule.keywords.join('\n');
  ruleMatchType.value = rule.matchType;
  ruleDestinationSettings.value = Object.fromEntries(rule.destinations.map((destination) => [
    destination.targetId,
    {
      template: destination.template,
      throttleSec: String(destination.pushStrategy.throttleSec || ''),
      silentFrom: String(destination.pushStrategy.silentFrom || ''),
      silentTo: String(destination.pushStrategy.silentTo || ''),
      maxPerHour: String(destination.pushStrategy.maxPerHour || ''),
      enabled: destination.enabled === 1,
    },
  ]));
  ruleAccounts.value = rule.sourceAccounts.join('\n');
  ruleGroups.value = rule.sourceGroups.join('\n');
  ruleSenderUids.value = rule.sourceSenderUids.join('\n');
  ruleSenderNames.value = rule.sourceSenderNames.join('\n');
  ruleIngestSources.value = [...rule.ingestSources];
}

function openEditRule(rule: RuleRow): void {
  editRule(rule);
  ruleModalOpen.value = true;
}

async function toggleRule(rule: RuleRow): Promise<void> {
  await run(async () => {
    await notifyApi.updateRule(rule.id, { enabled: rule.enabled !== 1 });
    await loadScopedData();
  });
}

async function deleteRule(rule: RuleRow): Promise<void> {
  const name = rule.name || rule.keywords.join('、');
  if (!confirm(t('admin.ui.telegram.phase1.confirmDeleteRule', { name }))) return;
  await run(async () => {
    await notifyApi.deleteRule(rule.id);
    await loadScopedData();
  });
}

async function batchRules(action: 'enable' | 'disable' | 'delete'): Promise<void> {
  if (!selectedRuleIds.value.length) return;
  if (action === 'delete'
    && !confirm(t('admin.ui.telegram.phase1.confirmBatchDelete', { count: selectedRuleIds.value.length }))) return;
  const ok = await run(async () => {
    await notifyApi.batchRules(action, selectedRuleIds.value);
    await loadScopedData();
  });
  if (ok) selectedRuleIds.value = [];
}

function buildImportRows(): RuleImportRow[] {
  const channel = selectedChannel.value;
  if (!channel) return [];
  if (importInput.value.trim().startsWith('[')) {
    const parsed: unknown = JSON.parse(importInput.value);
    if (!Array.isArray(parsed)) throw new Error('导入 JSON 必须是数组');
    if (parsed.some((row: unknown) => typeof row !== 'object' || row === null || Array.isArray(row))) {
      throw new Error('导入 JSON 数组中的每一项必须是对象');
    }
    return parsed.map((row: unknown) => ({
      platform: selectedPlatform.value,
      channelConfigId: channel.id,
      ...(row as Record<string, unknown>),
    } as RuleImportRow));
  }
  return importInput.value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [chatId, name, keywords, matchType = 'contains'] = line.split(',').map((part) => part.trim());
      return { platform: selectedPlatform.value, channelConfigId: channel.id, chatId, name, keywords, matchType };
    });
}

async function previewImport(): Promise<void> {
  await run(async () => {
    const rows = buildImportRows();
    importPreview.value = (await notifyApi.importRules(rows)).results ?? [];
  });
}

async function applyImport(): Promise<void> {
  const ok = await run(async () => {
    const rows = buildImportRows();
    importPreview.value = (await notifyApi.importRules(rows, true)).results ?? [];
    await loadScopedData();
  }, t('admin.ui.telegram.phase1.saved'));
  if (ok) {
    importModalOpen.value = false;
    importInput.value = '';
  }
}

watch(selectedPlatform, async () => {
  selectedChannelId.value = 0;
  selectedRuleIds.value = [];
  whitelistOverview.value = null;
  channelModalOpen.value = false;
  targetModalOpen.value = false;
  ruleModalOpen.value = false;
  importModalOpen.value = false;
  grantModalOpen.value = false;
  authCodeModalOpen.value = false;
  resetChannelForm();
  resetRuleForm();
  await refreshAll();
});

watch(activeSection, async (section) => {
  if (section === 'stats') await guardedLoad(loadStats);
});

onMounted(refreshAll);
</script>

<template>
  <section class="panel">
    <div class="panel-title">{{ $t('admin.ui.telegram.phase1.title') }}</div>
    <div v-if="feedback" class="feedback" :class="feedbackTone">{{ feedback }}</div>
    <div class="row channel-toolbar">
      <label class="modal-field top-filter">
        <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.platform') }}</span>
        <select v-model="selectedPlatform" class="tg-input">
          <option value="telegram">Telegram</option>
          <option value="discord">Discord</option>
        </select>
      </label>
      <label class="modal-field top-filter">
        <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.sections.channels') }}</span>
        <select v-model.number="selectedChannelId" class="tg-input" @change="onChannelSelected">
          <option v-for="channel in currentChannels" :key="channel.platform + ':' + channel.id" :value="channel.id">{{ channel.label }}</option>
        </select>
      </label>
      <button class="tg-btn ghost" :disabled="loading" @click="refreshAll">{{ $t('admin.ui.telegram.phase1.refresh') }}</button>
    </div>

    <div class="section-tabs" role="tablist" :aria-label="$t('admin.ui.telegram.phase1.title')">
      <button
        v-for="section in sections"
        :key="section.id"
        class="section-tab"
        role="tab"
        :aria-selected="activeSection === section.id"
        @click="activeSection = section.id"
      >{{ $t(section.labelKey) }}</button>
    </div>

    <div v-if="activeSection === 'channels'" class="entity-section">
      <header class="entity-section-head">
        <div class="entity-section-copy">
          <span class="entity-kicker">{{ platformLabel(selectedPlatform) }}</span>
          <h2>{{ $t('admin.ui.telegram.phase1.sections.channels') }}</h2>
          <p>{{ $t('admin.ui.telegram.phase1.channelsDescription') }}</p>
        </div>
        <div class="entity-section-actions">
          <span class="entity-count">{{ $t('admin.ui.telegram.phase1.itemsCount', { count: currentChannels.length }) }}</span>
          <button class="tg-btn" :disabled="busy" @click="openCreateChannel">{{ $t('admin.ui.telegram.phase1.createChannel') }}</button>
        </div>
      </header>

      <div v-if="!currentChannels.length" class="empty">{{ $t('admin.ui.telegram.phase1.noChannels') }}</div>
      <div v-else class="entity-card-grid">
        <article v-for="channel in currentChannels" :key="channel.id" class="route-row entity-card channel-card" :class="{ 'is-off': !channel.enabled }">
          <header class="entity-card-head">
            <div class="entity-avatar" :class="`platform-${channel.platform}`" aria-hidden="true">{{ channel.platform === 'telegram' ? 'T' : 'D' }}</div>
            <div class="entity-identity">
              <h3>{{ channel.label }}</h3>
              <p>{{ platformLabel(channel.platform) }} · #{{ formatNumber(channel.id) }}</p>
            </div>
            <span class="state-pill" :class="channel.enabled ? 'on' : 'off'">
              <i></i>{{ channel.enabled ? $t('admin.ui.telegram.phase1.enabled') : $t('admin.ui.telegram.phase1.disabled') }}
            </span>
          </header>

          <dl class="entity-meta-grid">
            <div>
              <dt>{{ $t('admin.ui.telegram.phase1.channelToken') }}</dt>
              <dd class="mono-value">{{ channel.botToken }}</dd>
            </div>
            <div v-if="channel.defaultTarget">
              <dt>{{ $t('admin.ui.telegram.phase1.defaultTarget') }}</dt>
              <dd>{{ channel.defaultTarget }}</dd>
            </div>
            <div v-if="channel.remarks" class="meta-wide">
              <dt>{{ $t('admin.ui.telegram.phase1.channelRemarks') }}</dt>
              <dd>{{ channel.remarks }}</dd>
            </div>
          </dl>

          <div
            v-if="channelTestState[channel.platform + ':' + channel.id]"
            class="entity-notice"
            :class="channelTestState[channel.platform + ':' + channel.id].tone"
            role="status"
            aria-live="polite"
          >
            <i></i>{{ channelTestState[channel.platform + ':' + channel.id].message }}
          </div>

          <footer class="entity-card-actions">
            <button class="entity-action" :aria-label="$t('admin.ui.telegram.phase1.entityActionAria', { action: $t('admin.ui.telegram.phase1.edit'), name: channel.label })" @click="openEditChannel(channel)">{{ $t('admin.ui.telegram.phase1.edit') }}</button>
            <button class="entity-action" :aria-label="$t('admin.ui.telegram.phase1.entityActionAria', { action: $t('admin.ui.telegram.phase1.test'), name: channel.label })" @click="testChannel(channel)">{{ $t('admin.ui.telegram.phase1.test') }}</button>
            <button class="entity-action" :aria-label="$t('admin.ui.telegram.phase1.entityActionAria', { action: channel.enabled ? $t('admin.ui.telegram.phase1.disable') : $t('admin.ui.telegram.phase1.enable'), name: channel.label })" @click="toggleChannel(channel)">{{ channel.enabled ? $t('admin.ui.telegram.phase1.disable') : $t('admin.ui.telegram.phase1.enable') }}</button>
            <button class="entity-action danger" :aria-label="$t('admin.ui.telegram.phase1.entityActionAria', { action: $t('admin.ui.telegram.phase1.delete'), name: channel.label })" @click="deleteChannel(channel)">{{ $t('admin.ui.telegram.phase1.delete') }}</button>
          </footer>
        </article>
      </div>
    </div>

    <div v-else-if="activeSection === 'targets'" class="entity-section">
      <header class="entity-section-head">
        <div class="entity-section-copy">
          <span class="entity-kicker">{{ selectedChannel?.label || platformLabel(selectedPlatform) }}</span>
          <h2>{{ $t('admin.ui.telegram.phase1.targets') }}</h2>
          <p>{{ $t('admin.ui.telegram.phase1.targetsDescription') }}</p>
        </div>
        <div class="entity-section-actions">
          <span class="entity-count">{{ $t('admin.ui.telegram.phase1.itemsCount', { count: targets.length }) }}</span>
          <button class="tg-btn" :disabled="busy" @click="openTargetModal">{{ $t('admin.ui.telegram.phase1.addTargetTitle') }}</button>
        </div>
      </header>

      <div v-if="!targets.length" class="empty">{{ $t('admin.ui.telegram.phase1.noTargets') }}</div>
      <div v-else class="entity-list">
        <article v-for="target in targets" :key="target.id" class="allow-chip entity-list-row" :class="{ 'is-off': !target.enabled }">
          <div class="entity-avatar small" aria-hidden="true">{{ target.chatType === 'private' ? '@' : '#' }}</div>
          <div class="entity-identity">
            <h3>{{ target.displayName || target.username || target.chatId }}</h3>
            <p><span class="mono-value">{{ target.chatId }}</span><span v-if="target.username"> · @{{ target.username }}</span></p>
          </div>
          <div class="entity-row-meta">
            <span>{{ chatTypeLabel(target.chatType) || entitySourceLabel(target.source) }}</span>
            <span class="state-pill" :class="target.enabled ? 'on' : 'off'"><i></i>{{ target.enabled ? $t('admin.ui.telegram.phase1.enabled') : $t('admin.ui.telegram.phase1.disabled') }}</span>
          </div>
          <div class="entity-row-actions">
            <button class="entity-action" :aria-label="$t('admin.ui.telegram.phase1.entityActionAria', { action: target.enabled ? $t('admin.ui.telegram.phase1.disable') : $t('admin.ui.telegram.phase1.enable'), name: target.displayName || target.chatId })" @click="toggleTarget(target)">{{ target.enabled ? $t('admin.ui.telegram.phase1.disable') : $t('admin.ui.telegram.phase1.enable') }}</button>
            <button class="entity-action danger" :aria-label="$t('admin.ui.telegram.phase1.entityActionAria', { action: $t('admin.ui.telegram.phase1.delete'), name: target.displayName || target.chatId })" @click="deleteTarget(target)">{{ $t('admin.ui.telegram.phase1.delete') }}</button>
          </div>
        </article>
      </div>
    </div>

    <div v-else-if="activeSection === 'whitelist'" class="entity-section">
      <header class="entity-section-head">
        <div class="entity-section-copy">
          <span class="entity-kicker">{{ selectedChannel?.label || platformLabel(selectedPlatform) }}</span>
          <h2>{{ $t('admin.ui.telegram.phase1.whitelist') }}</h2>
          <p>{{ $t('admin.ui.telegram.phase1.whitelistDescription') }}</p>
        </div>
        <div class="entity-section-actions">
          <span class="entity-count">{{ $t('admin.ui.telegram.phase1.itemsCount', { count: grants.length }) }}</span>
          <button class="tg-btn ghost" :disabled="busy" @click="openAuthCodeModal">{{ $t('admin.ui.telegram.phase1.generateCodeTitle') }}</button>
          <button class="tg-btn" :disabled="busy" @click="openGrantModal">{{ $t('admin.ui.telegram.phase1.addGrantTitle') }}</button>
        </div>
      </header>

      <section class="entity-subsection">
        <header class="entity-subsection-head">
          <div>
            <h3>{{ $t('admin.ui.telegram.phase1.authCodes') }}</h3>
            <p>{{ $t('admin.ui.telegram.phase1.authCodesDescription') }}</p>
          </div>
          <span class="entity-count">{{ formatNumber(authCodes.length) }}</span>
        </header>
        <div v-if="!authCodes.length" class="empty empty-inline">{{ $t('admin.ui.telegram.phase1.noAuthCodes') }}</div>
        <div v-else class="entity-list compact-list">
          <article v-for="code in authCodes" :key="code.id" class="auth-code-row entity-list-row">
            <div class="entity-avatar small key-avatar" aria-hidden="true">K</div>
            <div class="entity-identity">
              <h3><code>{{ code.code }}</code></h3>
              <p>{{ code.note || `#${code.id}` }}</p>
            </div>
            <div class="auth-code-stats">
              <span class="level-pill">{{ accessLevelLabel(code.level) }}</span>
              <span>{{ $t('admin.ui.telegram.phase1.usageLabel') }} {{ formatNumber(code.usedCount) }}/{{ formatNumber(code.maxUses) }}</span>
              <span>{{ $t('admin.ui.telegram.phase1.expiresLabel') }} {{ formatTime(code.expiresAt) }}</span>
            </div>
            <div class="entity-row-actions">
              <button class="entity-action danger" :aria-label="$t('admin.ui.telegram.phase1.entityActionAria', { action: $t('admin.ui.telegram.phase1.revoke'), name: code.code })" @click="revokeAuthCode(code)">{{ $t('admin.ui.telegram.phase1.revoke') }}</button>
            </div>
          </article>
        </div>
      </section>

      <section class="entity-subsection">
        <header class="entity-subsection-head">
          <div>
            <h3>{{ $t('admin.ui.telegram.phase1.accessGrants') }}</h3>
            <p>{{ $t('admin.ui.telegram.phase1.accessGrantsDescription') }}</p>
          </div>
          <span class="entity-count">{{ grants.length }}</span>
        </header>
        <div v-if="!grants.length" class="empty">{{ $t('admin.ui.telegram.phase1.noGrants') }}</div>
        <div v-else class="entity-list">
          <article v-for="grant in grants" :key="grant.id" class="allow-chip entity-list-row" :class="{ 'is-off': !grant.enabled }">
            <div class="entity-avatar small shield-avatar" aria-hidden="true">W</div>
            <div class="entity-identity">
              <h3>{{ grantChatDisplay(grant) }}</h3>
              <p>{{ grantScopeLabel(grant) }} · {{ entitySourceLabel(grant.source) || chatTypeLabel(grant.chatType) }}</p>
            </div>
            <div class="entity-row-meta">
              <select
                :value="grant.level"
                class="mini-select level-select"
                :aria-label="$t('admin.ui.telegram.phase1.accessLevel')"
                @change="updateGrantLevel(grant, ($event.target as HTMLSelectElement).value)"
              ><option value="viewer">{{ accessLevelLabel('viewer') }}</option><option value="admin">{{ accessLevelLabel('admin') }}</option><option value="owner">{{ accessLevelLabel('owner') }}</option></select>
              <span class="state-pill" :class="grant.enabled ? 'on' : 'off'"><i></i>{{ grant.enabled ? $t('admin.ui.telegram.phase1.enabled') : $t('admin.ui.telegram.phase1.disabled') }}</span>
            </div>
            <div class="entity-row-actions">
              <button class="entity-action" :aria-label="$t('admin.ui.telegram.phase1.entityActionAria', { action: $t('admin.ui.telegram.phase1.overview'), name: grantChatDisplay(grant) })" @click="showGrantOverview(grant)">{{ $t('admin.ui.telegram.phase1.overview') }}</button>
              <button class="entity-action" :aria-label="$t('admin.ui.telegram.phase1.entityActionAria', { action: grant.enabled ? $t('admin.ui.telegram.phase1.disable') : $t('admin.ui.telegram.phase1.enable'), name: grantChatDisplay(grant) })" @click="toggleGrant(grant)">{{ grant.enabled ? $t('admin.ui.telegram.phase1.disable') : $t('admin.ui.telegram.phase1.enable') }}</button>
              <button class="entity-action danger" :aria-label="$t('admin.ui.telegram.phase1.entityActionAria', { action: $t('admin.ui.telegram.phase1.delete'), name: grantChatDisplay(grant) })" @click="deleteGrant(grant)">{{ $t('admin.ui.telegram.phase1.delete') }}</button>
            </div>
          </article>
        </div>
        <div v-if="whitelistOverview" class="route-list whitelist-overview">
          <div class="panel-title">{{ $t('admin.ui.telegram.phase1.whitelistOverview') }}</div>
          <div class="muted">{{ whitelistOverview.grant ? grantChatDisplay(whitelistOverview.grant) + ' · ' + grantScopeLabel(whitelistOverview.grant) : '' }}</div>
          <div class="muted">{{ $t('admin.ui.telegram.phase1.ruleCountSummary', { count: whitelistOverview.rules?.length ?? 0 }) }}</div>
          <div v-if="!whitelistOverview.rules?.length" class="empty empty-inline">{{ $t('admin.ui.telegram.phase1.noRulesForGrant') }}</div>
          <div v-for="rule in whitelistOverview.rules" :key="rule.id" class="rule-detail-card">
            <div><strong>#{{ rule.id }} {{ rule.name || rule.keywords.join('、') }}</strong> {{ rule.enabled ? '✅' : '🔇' }}</div>
            <div>{{ $t('admin.ui.telegram.phase1.ruleKeywordsLabel') }}{{ rule.keywords.join('、') }} · {{ matchTypeLabel(rule.matchType) }}</div>
            <div>{{ $t('admin.ui.telegram.phase1.ruleSourcesLabel') }}{{ rule.ingestSources.map(ingestSourceLabel).join(' · ') }}</div>
            <div>
              {{ $t('admin.ui.telegram.phase1.ruleAccountsLabel') }}{{ rule.sourceAccounts.length ? rule.sourceAccounts.join(', ') : $t('admin.ui.telegram.phase1.ruleScopeAll') }}
              · {{ $t('admin.ui.telegram.phase1.ruleGroupsLabel') }}{{ rule.sourceGroups.length ? rule.sourceGroups.join(', ') : $t('admin.ui.telegram.phase1.ruleScopeAll') }}
            </div>
            <div v-if="rule.sourceSenderUids.length || rule.sourceSenderNames.length">
              {{ $t('admin.ui.telegram.phase1.ruleSendersLabel') }}{{ [...rule.sourceSenderUids, ...rule.sourceSenderNames].join(', ') }}
            </div>
          </div>
          <div class="muted">{{ $t('admin.ui.telegram.phase1.pushCountSummary', { count: whitelistOverview.pushes?.length ?? 0 }) }}</div>
          <div class="muted">{{ $t('admin.ui.telegram.phase1.logCountSummary', { count: whitelistOverview.logs?.length ?? 0 }) }}</div>
        </div>
      </section>
    </div>

    <div v-else-if="activeSection === 'rules'" class="entity-section">
      <header class="entity-section-head">
        <div class="entity-section-copy">
          <span class="entity-kicker">{{ selectedChannel?.label || platformLabel(selectedPlatform) }}</span>
          <h2>{{ $t('admin.ui.telegram.phase1.rules') }}</h2>
          <p>{{ $t('admin.ui.telegram.phase1.rulesDescription') }}</p>
        </div>
        <div class="entity-section-actions">
          <span class="entity-count">{{ $t('admin.ui.telegram.phase1.itemsCount', { count: rules.length }) }}</span>
          <button class="tg-btn ghost" :disabled="busy" @click="openImportModal">{{ $t('admin.ui.telegram.phase1.importRules') }}</button>
          <button class="tg-btn" :disabled="busy" @click="openCreateRule">{{ $t('admin.ui.telegram.phase1.createRule') }}</button>
        </div>
      </header>

      <div class="batch-toolbar" :class="{ active: selectedRuleIds.length > 0 }">
        <span>{{ selectedRuleIds.length ? $t('admin.ui.telegram.phase1.selectedCount', { count: selectedRuleIds.length }) : $t('admin.ui.telegram.phase1.selectRulesHint') }}</span>
        <div class="batch-actions">
          <button class="entity-action" :disabled="busy || !selectedRuleIds.length" @click="batchRules('enable')">{{ $t('admin.ui.telegram.phase1.batchEnable') }}</button>
          <button class="entity-action" :disabled="busy || !selectedRuleIds.length" @click="batchRules('disable')">{{ $t('admin.ui.telegram.phase1.batchDisable') }}</button>
          <button class="entity-action danger" :disabled="busy || !selectedRuleIds.length" @click="batchRules('delete')">{{ $t('admin.ui.telegram.phase1.batchDelete') }}</button>
        </div>
      </div>

      <div v-if="!rules.length" class="empty">{{ $t('admin.ui.telegram.phase1.noRules') }}</div>
      <div v-else class="rule-card-list">
        <article v-for="rule in rules" :key="rule.id" class="route-row rule-card" :class="{ 'is-off': !rule.enabled }">
          <label class="rule-selector">
            <input v-model="selectedRuleIds" type="checkbox" :value="rule.id" />
            <span class="admin-sr-only">#{{ rule.id }} {{ rule.name || rule.keywords.join('、') }}</span>
          </label>
          <div class="rule-main">
            <header class="rule-head">
              <div class="entity-identity">
                <h3>{{ rule.name || rule.keywords.join('、') }}</h3>
                <p>#{{ rule.id }} · {{ $t('admin.ui.telegram.phase1.destinationCount', { count: rule.destinations.length }) }}</p>
              </div>
              <span class="state-pill" :class="rule.enabled ? 'on' : 'off'"><i></i>{{ rule.enabled ? $t('admin.ui.telegram.phase1.enabled') : $t('admin.ui.telegram.phase1.disabled') }}</span>
            </header>

            <div class="rule-tags">
              <span class="level-pill">{{ matchTypeLabel(rule.matchType) }}</span>
              <span v-for="keyword in rule.keywords" :key="keyword" class="data-chip keyword-chip">{{ keyword }}</span>
              <span v-for="source in rule.ingestSources" :key="source" class="data-chip">{{ ingestSourceLabel(source) }}</span>
              <span v-for="destination in rule.destinations" :key="destination.id" class="data-chip route-chip">
                {{ destinationLabel(destination) }}
              </span>
            </div>
          </div>
          <div class="rule-metric">
            <strong>{{ formatNumber(rule.hitCount) }}</strong>
            <span>{{ $t('admin.ui.telegram.phase1.hits') }}</span>
          </div>
          <div class="entity-row-actions rule-actions">
            <button class="entity-action" :aria-label="$t('admin.ui.telegram.phase1.entityActionAria', { action: $t('admin.ui.telegram.phase1.edit'), name: rule.name || rule.keywords.join('、') })" @click="openEditRule(rule)">{{ $t('admin.ui.telegram.phase1.edit') }}</button>
            <button class="entity-action" :aria-label="$t('admin.ui.telegram.phase1.entityActionAria', { action: rule.enabled ? $t('admin.ui.telegram.phase1.disable') : $t('admin.ui.telegram.phase1.enable'), name: rule.name || rule.keywords.join('、') })" @click="toggleRule(rule)">{{ rule.enabled ? $t('admin.ui.telegram.phase1.disable') : $t('admin.ui.telegram.phase1.enable') }}</button>
            <button class="entity-action danger" :aria-label="$t('admin.ui.telegram.phase1.entityActionAria', { action: $t('admin.ui.telegram.phase1.delete'), name: rule.name || rule.keywords.join('、') })" @click="deleteRule(rule)">{{ $t('admin.ui.telegram.phase1.delete') }}</button>
          </div>
        </article>
      </div>
    </div>

    <div v-else class="editor-grid">
      <label class="field-label">{{ $t('admin.ui.telegram.phase1.sections.stats') }}</label>
      <div class="field-body">
        <div class="stats-dashboard">
          <div class="stats-cards">
            <div class="stat-card">
              <span>{{ $t('admin.ui.telegram.phase1.totalHits') }}</span>
          <strong>{{ formatNumber(overviewTotals.hitCount) }}</strong>
            </div>
            <div class="stat-card">
              <span>{{ $t('admin.ui.telegram.phase1.totalPushes') }}</span>
          <strong>{{ formatNumber(overviewTotals.pushCount) }}</strong>
            </div>
            <div class="stat-card">
              <span>{{ $t('admin.ui.telegram.phase1.successRate') }}</span>
              <strong>{{ formatPercent(overviewTotals.successRate) }}</strong>
            </div>
            <div class="stat-card danger">
              <span>{{ $t('admin.ui.telegram.phase1.totalFailures') }}</span>
          <strong>{{ formatNumber(overviewTotals.failedCount) }}</strong>
            </div>
          </div>

          <div class="stats-panel channel-summary">
            <div class="stats-panel-title">{{ $t('admin.ui.telegram.phase1.overview') }}</div>
            <div v-if="!channelOverview.length" class="empty empty-inline">{{ $t('admin.ui.telegram.phase1.noStats') }}</div>
            <div v-for="channel in channelOverview" :key="channel.platform + ':' + channel.channelConfigId" class="metric-row">
              <div class="metric-main">
                <strong>{{ platformLabel(channel.platform) }} #{{ formatNumber(channel.channelConfigId) }}</strong>
                <span>{{ $t('admin.ui.telegram.phase1.chatCountSummary', { count: channel.chatCount }) }} · {{ $t('admin.ui.telegram.phase1.ruleCountSummary', { count: channel.ruleCount }) }}</span>
              </div>
              <div class="metric-values">
                <strong>{{ formatStatsRatio(channel) }}</strong>
                <span>{{ formatPercent(channel.successRate) }}</span>
              </div>
            </div>
          </div>

          <div class="stats-columns">
            <div class="stats-panel">
              <div class="stats-panel-title">{{ $t('admin.ui.telegram.phase1.statsByChat') }}</div>
              <div v-if="!chatStats.length" class="empty empty-inline">{{ $t('admin.ui.telegram.phase1.noStats') }}</div>
              <div v-for="row in chatStats" :key="row.chatId" class="metric-row">
                <div class="metric-main">
                  <strong>{{ statsLabel(row, '-') }}</strong>
                  <span v-if="row.displayName && row.chatId">{{ row.chatId }}</span>
                </div>
                <div class="metric-values">
                  <strong>{{ formatStatsRatio(row) }}</strong>
                  <span>{{ formatPercent(row.successRate) }}</span>
                </div>
              </div>
            </div>

            <div class="stats-panel">
              <div class="stats-panel-title">{{ $t('admin.ui.telegram.phase1.statsByRule') }}</div>
              <div v-if="!ruleStats.length" class="empty empty-inline">{{ $t('admin.ui.telegram.phase1.noStats') }}</div>
              <div v-for="row in ruleStats" :key="row.ruleId" class="metric-row">
                <div class="metric-main">
                  <strong>#{{ row.ruleId }} {{ statsLabel(row, 'rule') }}</strong>
                </div>
                <div class="metric-values">
                  <strong>{{ formatStatsRatio(row) }}</strong>
                  <span>{{ formatPercent(row.successRate) }}</span>
                </div>
              </div>
            </div>

            <div class="stats-panel">
              <div class="stats-panel-title">{{ $t('admin.ui.telegram.phase1.statsByKeyword') }}</div>
              <div v-if="!keywordStats.length" class="empty empty-inline">{{ $t('admin.ui.telegram.phase1.noStats') }}</div>
              <div v-for="row in keywordStats" :key="row.keyword" class="metric-row">
                <div class="metric-main">
                  <strong>{{ statsLabel(row, '-') }}</strong>
                </div>
                <div class="metric-values">
                  <strong>{{ formatStatsRatio(row) }}</strong>
                  <span>{{ formatPercent(row.successRate) }}</span>
                </div>
              </div>
            </div>
          </div>

          <div class="events-grid">
            <div class="stats-panel event-panel">
              <div class="stats-panel-title">
                <span>{{ $t('admin.ui.telegram.phase1.failureList') }}</span>
                <small>{{ formatNumber(visibleFailures.length) }}/{{ formatNumber(failures.length) }}</small>
              </div>
              <div v-if="!visibleFailures.length" class="empty empty-inline">{{ $t('admin.ui.telegram.phase1.noFailures') }}</div>
              <div v-for="row in visibleFailures" :key="row.id" class="event-row">
                <div class="event-main">
                  <strong>#{{ row.id }} · {{ row.targetChat }}</strong>
                  <span>{{ row.lastError || pushStatusLabel(row.status) }}</span>
                </div>
                <time>{{ formatTime(row.updatedAt) }}</time>
              </div>
            </div>

            <div class="stats-panel event-panel">
              <div class="stats-panel-title">
                <span>{{ $t('admin.ui.telegram.phase1.activityStreams') }}</span>
                <small>{{ formatNumber(visibleLogs.length) }}/{{ formatNumber(logs.length) }}</small>
              </div>
              <div v-if="!visibleLogs.length" class="empty empty-inline">{{ $t('admin.ui.telegram.phase1.noLogs') }}</div>
              <div v-for="row in visibleLogs" :key="row.id" class="event-row">
                <div class="event-main">
                  <strong>{{ activityActionLabel(row.action) }}</strong>
                  <span>{{ activityKindLabel(row.kind) }} · {{ row.chatId || '-' }}</span>
                </div>
                <time>{{ formatTime(row.createdAt) }}</time>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <ModalDialog
      :open="channelModalOpen"
      :title="editingChannelId ? t('admin.ui.telegram.phase1.editChannelTitle') : t('admin.ui.telegram.phase1.createChannelTitle')"
      form-id="notify-channel-form"
      @close="closeChannelModal"
      @submit="saveChannel"
    >
      <div class="modal-form">
        <div class="row">
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.channelLabel') }}</span>
            <input v-model="channelLabel" class="tg-input" autocomplete="off" required :placeholder="$t('admin.ui.telegram.phase1.channelLabel')" />
          </label>
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.channelToken') }}</span>
            <input v-model="channelToken" class="tg-input" type="password" autocomplete="new-password" :required="!editingChannelId" :placeholder="editingChannelId ? $t('admin.ui.telegram.phase1.channelTokenKeep') : $t('admin.ui.telegram.phase1.channelToken')" />
          </label>
          <label v-if="selectedPlatform === 'discord'" class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.discordApplicationId') }}</span>
            <input v-model="channelApplicationId" class="tg-input" inputmode="numeric" autocomplete="off" :placeholder="$t('admin.ui.telegram.phase1.discordApplicationId')" />
          </label>
        </div>
        <div class="row">
          <label class="modal-field">
            <span class="modal-field-label">{{ selectedPlatform === 'telegram' ? $t('admin.ui.telegram.phase1.telegramApiRoot') : $t('admin.ui.telegram.phase1.discordApiBase') }}</span>
            <input v-model="channelApiBase" class="tg-input" type="url" autocomplete="url" :placeholder="selectedPlatform === 'telegram' ? $t('admin.ui.telegram.phase1.telegramApiRoot') : $t('admin.ui.telegram.phase1.discordApiBase')" />
          </label>
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.defaultTarget') }}</span>
            <input v-model="channelDefaultTarget" class="tg-input" autocomplete="off" :placeholder="$t('admin.ui.telegram.phase1.defaultTarget')" />
          </label>
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.channelRemarks') }}</span>
            <input v-model="channelRemarks" class="tg-input" autocomplete="off" :placeholder="$t('admin.ui.telegram.phase1.channelRemarks')" />
          </label>
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.channelLocale') }}</span>
            <select v-model="channelLocale" class="tg-input">
              <option value="zh-CN">{{ $t('common.chinese') }}</option>
              <option value="en">{{ $t('common.english') }}</option>
            </select>
          </label>
        </div>
      </div>
      <template #footer>
        <div v-if="feedback" class="feedback modal-feedback" :class="feedbackTone" role="status" aria-live="polite">{{ feedback }}</div>
        <button class="tg-btn ghost" type="button" @click="closeChannelModal">{{ editingChannelId ? $t('admin.ui.telegram.phase1.cancelEdit') : $t('common.close') }}</button>
        <button class="tg-btn" type="submit" form="notify-channel-form" :disabled="busy">{{ editingChannelId ? $t('admin.ui.telegram.phase1.updateChannel') : $t('admin.ui.telegram.phase1.createChannel') }}</button>
      </template>
    </ModalDialog>

    <ModalDialog
      :open="targetModalOpen"
      :title="t('admin.ui.telegram.phase1.addTargetTitle')"
      form-id="notify-target-form"
      @close="closeTargetModal"
      @submit="addTargetsFromInput"
    >
      <div class="modal-form">
        <label class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.target') }}</span>
          <input v-model="targetInput" class="tg-input wide" autocomplete="off" required :placeholder="$t('admin.ui.telegram.phase1.targetPlaceholder')" />
        </label>
      </div>
      <template #footer>
        <div v-if="feedback" class="feedback modal-feedback" :class="feedbackTone" role="status" aria-live="polite">{{ feedback }}</div>
        <button class="tg-btn ghost" type="button" @click="closeTargetModal">{{ $t('common.close') }}</button>
        <button class="tg-btn" type="submit" form="notify-target-form" :disabled="busy">{{ $t('admin.ui.telegram.phase1.add') }}</button>
      </template>
    </ModalDialog>

    <ModalDialog
      :open="ruleModalOpen"
      :title="editingRuleId ? t('admin.ui.telegram.phase1.editRuleTitle') : t('admin.ui.telegram.phase1.createRuleTitle')"
      width="min(960px, 100%)"
      form-id="notify-rule-form"
      @close="closeRuleModal"
      @submit="saveRule"
    >
      <div class="modal-form">
        <fieldset class="source-picker destination-picker">
          <legend>{{ $t('admin.ui.telegram.phase1.deliveryDestinations') }}</legend>
          <label v-for="target in allTargets" :key="target.id" class="checkbox destination-option">
            <input v-model="ruleTargetIds" type="checkbox" :value="target.id" :disabled="target.enabled !== 1 && !ruleTargetIds.includes(target.id)" />
            <span>{{ targetLabel(target) }}</span>
          </label>
          <small v-if="!allTargets.length" class="source-error">{{ $t('admin.ui.telegram.phase1.noTargets') }}</small>
          <small v-else-if="!ruleHasDestinations" class="source-error">{{ $t('admin.ui.telegram.phase1.destinationRequired') }}</small>
          <small class="muted">{{ $t('admin.ui.telegram.phase1.destinationPolicyHint') }}</small>
        </fieldset>
        <section v-for="target in selectedRuleTargets" :key="target.id" class="source-picker destination-settings-card">
          <div class="entity-subsection-head">
            <div>
              <h3>{{ targetLabel(target) }}</h3>
              <p>{{ $t('admin.ui.telegram.phase1.destinationSettings') }}</p>
            </div>
            <label class="checkbox">
              <input v-model="ruleDestinationSettings[target.id].enabled" type="checkbox" />
              <span>{{ $t('admin.ui.telegram.phase1.routeEnabled') }}</span>
            </label>
          </div>
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.templatePlaceholder') }}</span>
            <textarea v-model="ruleDestinationSettings[target.id].template" class="tg-input wide" rows="2" :placeholder="$t('admin.ui.telegram.phase1.templatePlaceholder')"></textarea>
          </label>
          <div class="row">
            <label class="modal-field"><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.throttlePlaceholder') }}</span><input v-model="ruleDestinationSettings[target.id].throttleSec" class="tg-input" type="number" min="0" :placeholder="$t('admin.ui.telegram.phase1.throttlePlaceholder')" /></label>
            <label class="modal-field"><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.silentFromPlaceholder') }}</span><input v-model="ruleDestinationSettings[target.id].silentFrom" class="tg-input" type="time" :placeholder="$t('admin.ui.telegram.phase1.silentFromPlaceholder')" /></label>
            <label class="modal-field"><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.silentToPlaceholder') }}</span><input v-model="ruleDestinationSettings[target.id].silentTo" class="tg-input" type="time" :placeholder="$t('admin.ui.telegram.phase1.silentToPlaceholder')" /></label>
            <label class="modal-field"><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.maxPerHourPlaceholder') }}</span><input v-model="ruleDestinationSettings[target.id].maxPerHour" class="tg-input" type="number" min="0" :placeholder="$t('admin.ui.telegram.phase1.maxPerHourPlaceholder')" /></label>
          </div>
        </section>
        <div class="row">
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.ruleName') }}</span>
            <input v-model="ruleName" class="tg-input" autocomplete="off" :placeholder="$t('admin.ui.telegram.phase1.ruleName')" />
          </label>
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.matchType') }}</span>
            <select v-model="ruleMatchType" class="tg-input">
              <option value="contains">{{ $t('admin.ui.telegram.phase1.matchContains') }}</option>
              <option value="exact">{{ $t('admin.ui.telegram.phase1.matchExact') }}</option>
              <option value="regex">{{ $t('admin.ui.telegram.phase1.matchRegex') }}</option>
            </select>
          </label>
        </div>
        <label class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.keywordSearchLabel') }}</span>
          <textarea v-model="ruleKeywords" class="tg-input wide" rows="3" :placeholder="$t('admin.ui.telegram.phase1.keywordsPlaceholder')"></textarea>
        </label>
        <small v-if="!ruleHasCondition" class="source-error">{{ $t('admin.ui.telegram.phase1.ruleConditionRequired') }}</small>
        <fieldset class="source-picker">
          <legend>{{ $t('admin.ui.telegram.phase1.ingestSourcesTitle') }}</legend>
          <label v-for="option in ingestSourceOptions" :key="option.value" class="checkbox">
            <input v-model="ruleIngestSources" type="checkbox" :value="option.value" />
            <span>{{ $t(option.labelKey) }}</span>
          </label>
          <small v-if="ruleIngestSources.length === 0" class="source-error">{{ $t('admin.ui.telegram.phase1.ingestSourcesRequired') }}</small>
        </fieldset>
        <div class="row">
          <label class="modal-field"><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.accountsPlaceholder') }}</span><input v-model="ruleAccounts" class="tg-input" autocomplete="off" :placeholder="$t('admin.ui.telegram.phase1.accountsPlaceholder')" /></label>
          <label class="modal-field"><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.groupsPlaceholderNew') }}</span><input v-model="ruleGroups" class="tg-input" autocomplete="off" :placeholder="$t('admin.ui.telegram.phase1.groupsPlaceholderNew')" /></label>
          <label class="modal-field"><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.senderUidPlaceholder') }}</span><input v-model="ruleSenderUids" class="tg-input" autocomplete="off" :placeholder="$t('admin.ui.telegram.phase1.senderUidPlaceholder')" /></label>
          <label class="modal-field"><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.senderNamePlaceholder') }}</span><input v-model="ruleSenderNames" class="tg-input" autocomplete="off" :placeholder="$t('admin.ui.telegram.phase1.senderNamePlaceholder')" /></label>
        </div>
        <small class="muted">{{ $t('admin.ui.telegram.phase1.conditionLogicHint') }}</small>
      </div>
      <template #footer>
        <div v-if="feedback" class="feedback modal-feedback" :class="feedbackTone" role="status" aria-live="polite">{{ feedback }}</div>
        <button class="tg-btn ghost" type="button" @click="closeRuleModal">{{ editingRuleId ? $t('admin.ui.telegram.phase1.cancelEdit') : $t('common.close') }}</button>
        <button class="tg-btn" type="submit" form="notify-rule-form" :disabled="busy || ruleIngestSources.length === 0 || !ruleHasCondition || !ruleHasDestinations">{{ editingRuleId ? $t('admin.ui.telegram.phase1.updateRule') : $t('admin.ui.telegram.phase1.createRule') }}</button>
      </template>
    </ModalDialog>

    <ModalDialog
      :open="importModalOpen"
      :title="t('admin.ui.telegram.phase1.importRules')"
      width="min(760px, 100%)"
      form-id="notify-import-form"
      @close="closeImportModal"
      @submit="applyImport"
    >
      <div class="modal-form">
        <label class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.importRules') }}</span>
          <textarea v-model="importInput" class="tg-input wide" rows="5" required :placeholder="$t('admin.ui.telegram.phase1.importPlaceholder')"></textarea>
        </label>
        <div v-if="importPreview.length" class="route-list">
          <div v-for="row in importPreview" :key="row.index" class="route-row">
            <span>#{{ row.index + 1 }} {{ row.chatId }} · {{ row.name || row.keywords.join('、') }}</span>
            <span>{{ row.ok ? $t('admin.ui.telegram.phase1.previewOk') : $t('admin.ui.telegram.phase1.previewFailed') }}</span>
          </div>
        </div>
      </div>
      <template #footer>
        <div v-if="feedback" class="feedback modal-feedback" :class="feedbackTone" role="status" aria-live="polite">{{ feedback }}</div>
        <button class="tg-btn ghost" type="button" @click="closeImportModal">{{ $t('common.close') }}</button>
        <button class="tg-btn ghost" type="button" :disabled="busy" @click="previewImport">{{ $t('admin.ui.telegram.phase1.previewImport') }}</button>
        <button class="tg-btn" type="submit" form="notify-import-form" :disabled="busy">{{ $t('admin.ui.telegram.phase1.applyImport') }}</button>
      </template>
    </ModalDialog>

    <ModalDialog
      :open="grantModalOpen"
      :title="t('admin.ui.telegram.phase1.addGrantTitle')"
      form-id="notify-grant-form"
      @close="closeGrantModal"
      @submit="addGrant"
    >
      <div class="modal-form">
        <div class="row">
          <label class="modal-field"><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.grantChat') }}</span><input v-model="grantChatId" class="tg-input" autocomplete="off" required :placeholder="$t('admin.ui.telegram.phase1.grantChat')" /></label>
          <label class="modal-field"><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.grantUser') }}</span><input v-model="grantUserId" class="tg-input" autocomplete="off" :placeholder="$t('admin.ui.telegram.phase1.grantUser')" /></label>
          <label class="modal-field"><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.accessLevel') }}</span><select v-model="grantLevel" class="tg-input"><option value="viewer">{{ $t('admin.ui.telegram.phase1.levelViewer') }}</option><option value="admin">{{ $t('admin.ui.telegram.phase1.levelAdmin') }}</option><option value="owner">{{ $t('admin.ui.telegram.phase1.levelOwner') }}</option></select></label>
        </div>
      </div>
      <template #footer>
        <div v-if="feedback" class="feedback modal-feedback" :class="feedbackTone" role="status" aria-live="polite">{{ feedback }}</div>
        <button class="tg-btn ghost" type="button" @click="closeGrantModal">{{ $t('common.close') }}</button>
        <button class="tg-btn" type="submit" form="notify-grant-form" :disabled="busy">{{ $t('admin.ui.telegram.phase1.add') }}</button>
      </template>
    </ModalDialog>

    <ModalDialog
      :open="authCodeModalOpen"
      :title="t('admin.ui.telegram.phase1.generateCodeTitle')"
      width="min(640px, 100%)"
      form-id="notify-auth-code-form"
      @close="closeAuthCodeModal"
      @submit="createAuthCode"
    >
      <div class="modal-form">
        <div class="row">
          <label class="modal-field"><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.accessLevel') }}</span><select v-model="authLevel" class="tg-input"><option value="viewer">{{ $t('admin.ui.telegram.phase1.levelViewer') }}</option><option value="admin">{{ $t('admin.ui.telegram.phase1.levelAdmin') }}</option><option value="owner">{{ $t('admin.ui.telegram.phase1.levelOwner') }}</option></select></label>
          <label class="modal-field"><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.maxUses') }}</span><input v-model.number="authMaxUses" class="tg-input" type="number" min="1" step="1" required /></label>
          <label class="modal-field"><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.expiresHours') }}</span><input v-model.number="authExpiresHours" class="tg-input" type="number" min="1" step="1" required /></label>
        </div>
        <label class="modal-field"><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.codeNote') }}</span><input v-model="authNote" class="tg-input wide" autocomplete="off" :placeholder="$t('admin.ui.telegram.phase1.codeNote')" /></label>
        <code v-if="authCode" class="generated-code">{{ authCode }}</code>
      </div>
      <template #footer>
        <div v-if="feedback" class="feedback modal-feedback" :class="feedbackTone" role="status" aria-live="polite">{{ feedback }}</div>
        <button class="tg-btn ghost" type="button" @click="closeAuthCodeModal">{{ $t('common.close') }}</button>
        <button class="tg-btn" type="submit" form="notify-auth-code-form" :disabled="busy">{{ $t('admin.ui.telegram.phase1.generateCode') }}</button>
      </template>
    </ModalDialog>
  </section>
</template>
