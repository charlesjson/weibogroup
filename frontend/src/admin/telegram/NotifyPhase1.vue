<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import ModalDialog from '../ModalDialog.vue';
import { requestConfirm } from '../confirm-dialog';
import { createLatestTask } from '../../utils/latest-task';
import { localizedError } from '../../utils/api';
import * as notifyApi from '../../api/notify';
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
import ChannelSection from './ChannelSection.vue';
import TargetSection from './TargetSection.vue';
import AccessSection from './AccessSection.vue';
import RuleSection from './RuleSection.vue';
import StatsSection from './StatsSection.vue';
import { createNotificationLabels } from './labels';

const { t, locale }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const notificationLabels: ReturnType<typeof createNotificationLabels> = createNotificationLabels(t);
const chatTypeLabel: (value: string) => string = notificationLabels.chatType;
const platformLabel: (value: string) => string = notificationLabels.platform;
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
const loading = ref<boolean>(false);
const busy = ref<boolean>(false);
const feedback = ref<string>('');
const feedbackTone = ref<'error' | 'ok'>('error');

const channelModalOpen = ref<boolean>(false);
const editingChannelId = ref<number | null>(null);
const channelLabel = ref<string>('');
const channelToken = ref<string>('');
const channelApplicationId = ref<string>('');
const channelApiBase = ref<string>('');
const channelDefaultTarget = ref<string>('');
const channelRemarks = ref<string>('');
const channelLocale = ref<AppLocale>(locale.value as AppLocale);
const channelTestState = ref<Record<string, { message: string; tone: 'pending' | 'ok' | 'error' }>>({});

const targetModalOpen = ref<boolean>(false);
const targetInput = ref<string>('');
const grantModalOpen = ref<boolean>(false);
const authCodeModalOpen = ref<boolean>(false);
const grantChatId = ref<string>('');
const grantUserId = ref<string>('');
const grantLevel = ref<PermissionLevel>('viewer');
const authLevel = ref<PermissionLevel>('admin');
const authMaxUses = ref<number>(1);
const authExpiresHours = ref<number>(24);
const authNote = ref<string>('');
const authCode = ref<string>('');

const ruleModalOpen = ref<boolean>(false);
const importModalOpen = ref<boolean>(false);
const editingRuleId = ref<number | null>(null);
const ruleTargetIds = ref<number[]>([]);
const ruleName = ref<string>('');
const ruleKeywords = ref<string>('');
const ruleMatchType = ref<RuleMatchType>('contains');
const ruleAccounts = ref<string>('');
const ruleGroups = ref<string>('');
const ruleSenderUids = ref<string>('');
const ruleSenderNames = ref<string>('');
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
const importInput = ref<string>('');
const importPreview = ref<ImportPreviewRow[]>([]);

const ingestSourceOptions: { value: string; labelKey: string }[] = [
  { value: 'realtime', labelKey: 'admin.ui.telegram.phase1.ingestRealtime' },
  { value: 'latest-poll', labelKey: 'admin.ui.telegram.phase1.ingestLatestPoll' },
  { value: 'startup', labelKey: 'admin.ui.telegram.phase1.ingestStartup' },
  { value: 'catchup', labelKey: 'admin.ui.telegram.phase1.ingestCatchup' },
  { value: 'backfill', labelKey: 'admin.ui.telegram.phase1.ingestBackfill' },
  { value: 'manual-history', labelKey: 'admin.ui.telegram.phase1.ingestManualHistory' },
  { value: 'viewer-sync', labelKey: 'admin.ui.telegram.phase1.ingestViewerSync' },
  { value: 'viewer-older', labelKey: 'admin.ui.telegram.phase1.ingestViewerOlder' },
];

const overviewTotals = ref<OverviewTotals>({
  pushCount: 0,
  hitCount: 0,
  sentCount: 0,
  failedCount: 0,
  successRate: 1,
});
const channelOverview = ref<ChannelOverviewRow[]>([]);
const chatStats = ref<StatsRow[]>([]);
const ruleStats = ref<StatsRow[]>([]);
const keywordStats = ref<StatsRow[]>([]);
const failures = ref<
  Array<{ id: number; targetChat: string; status: string; lastError: string; updatedAt: number }>
>([]);
const whitelistOverview = ref<{
  grant?: GrantRow;
  rules?: RuleRow[];
  pushes?: Array<{ id: number; status: string; targetChat: string; createdAt: number }>;
  logs?: LogRow[];
} | null>(null);
const visibleFailures = computed<typeof failures.value>(() => failures.value.slice(0, 30));
const visibleLogs = computed<LogRow[]>(() => logs.value.slice(0, 30));

// A rule needs at least one match condition (keyword or sender filter);
// the backend rejects condition-less rules, so block them client-side too.
const ruleHasCondition = computed<boolean>(
  () =>
    normalizeList(ruleKeywords.value).length > 0 ||
    normalizeList(ruleSenderUids.value).length > 0 ||
    normalizeList(ruleSenderNames.value).length > 0,
);
const ruleHasDestinations = computed<boolean>(() => ruleTargetIds.value.length > 0);
const selectedRuleTargets = computed<typeof allTargets.value>(() =>
  allTargets.value.filter((target) => ruleTargetIds.value.includes(target.id)),
);

const currentChannels = computed<typeof telegramChannels.value>(() =>
  selectedPlatform.value === 'telegram' ? telegramChannels.value : discordChannels.value,
);
const selectedChannel = computed<(typeof currentChannels.value)[number] | null>(
  () =>
    currentChannels.value.find((row) => row.id === selectedChannelId.value) ??
    currentChannels.value[0] ??
    null,
);

function channelLabelForTarget(target: TargetRow): string {
  return (
    currentChannels.value.find((channel) => channel.id === target.channelConfigId)?.label ||
    `Bot #${target.channelConfigId}`
  );
}

function targetLabel(target: TargetRow): string {
  const chat: string = target.displayName ? `${target.displayName} (${target.chatId})` : target.chatId;
  return `${channelLabelForTarget(target)} → ${chat}`;
}

function destinationLabel(destination: RuleRow['destinations'][number]): string {
  const target: (typeof allTargets.value)[number] | undefined = allTargets.value.find(
    (entry) => entry.id === destination.targetId,
  );
  if (target) return targetLabel(target);
  const channel: (typeof currentChannels.value)[number] | undefined = currentChannels.value.find(
    (entry) => entry.id === destination.channelConfigId,
  );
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

watch(
  ruleTargetIds,
  (targetIds) => {
    for (const targetId of targetIds) ensureDestinationSettings(targetId);
  },
  { deep: true },
);

// Grants added manually lack a display name; push targets for the same chat
// often have one (backfilled from the platform), so reuse it for display.
const targetNameByChatId = computed<Map<string, string>>(() => {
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
let refreshFailed: boolean = false;
async function run(action: () => Promise<void>, success = ''): Promise<boolean> {
  busy.value = true;
  refreshFailed = false;
  try {
    await action();
    feedback.value = refreshFailed ? t('admin.ui.savedRefreshFailed') : success;
    feedbackTone.value = refreshFailed ? 'error' : 'ok';
    return true;
  } catch (error: unknown) {
    feedback.value = localizedError(error);
    feedbackTone.value = 'error';
    return false;
  } finally {
    busy.value = false;
  }
}

function normalizeList(raw: string): string[] {
  return raw
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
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
  const defaultTarget:
    | {
        id: number;
        platform: Platform;
        channelConfigId: number;
        chatId: string;
        chatType: string;
        displayName: string;
        username: string;
        source: string;
        enabled: number;
      }
    | undefined =
    targets.value.find((target) => target.enabled === 1) ??
    allTargets.value.find((target) => target.enabled === 1);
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
      const settings: DestinationSettings = ensureDestinationSettings(targetId);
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
  const [telegramData, discordData]: [ChannelRow[], ChannelRow[]] = await Promise.all([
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

function scopedRead<T>(
  load: (platform: Platform, channelId: number, signal: AbortSignal) => Promise<T>,
  commit: (value: T) => void,
) {
  return createLatestTask({
    load: (signal) => load(selectedPlatform.value, selectedChannelId.value, signal),
    commit,
    error: (error) => {
      refreshFailed = true;
      feedback.value = localizedError(error);
      feedbackTone.value = 'error';
    },
  });
}
const scopedReads = {
  targets: scopedRead(notifyApi.listTargets, (value) => {
    targets.value = value;
  }),
  allTargets: scopedRead(
    (platform, _id, signal) => notifyApi.listAllTargets(platform, signal),
    (value) => {
      allTargets.value = value;
    },
  ),
  grants: scopedRead(notifyApi.listGrants, (value) => {
    grants.value = value;
  }),
  rules: scopedRead(notifyApi.listRules, (value) => {
    rules.value = value;
    const ids: Set<number> = new Set(value.map((row) => row.id));
    selectedRuleIds.value = selectedRuleIds.value.filter((id) => ids.has(id));
  }),
  codes: scopedRead(
    (_platform, _id, signal) => notifyApi.listAuthCodes(signal),
    (value) => {
      authCodes.value = value;
    },
  ),
} satisfies Record<string, ReturnType<typeof scopedRead>>;
type ScopedRead = keyof typeof scopedReads;
const sectionReads: Record<SectionId, ScopedRead[]> = {
  channels: [],
  targets: ['targets'],
  whitelist: ['targets', 'grants', 'rules', 'codes'],
  rules: ['targets', 'allTargets', 'rules'],
  stats: [],
};
async function loadScopedData(parts = sectionReads[activeSection.value]): Promise<void> {
  if (!selectedChannel.value) return;
  await Promise.all(parts.map((part) => scopedReads[part].run()));
}
const statsRequest: { run: () => Promise<void>; refresh: () => Promise<void>; cancel: () => void } =
  scopedRead(
    async (platform, channelId, signal) => {
      const [overview, chats, ruleData, keywords, activity]: [
        notifyApi.NotifyStatsOverview,
        StatsRow[],
        StatsRow[],
        StatsRow[],
        LogRow[],
      ] = await Promise.all([
        notifyApi.getStatsOverview(platform, channelId, signal),
        notifyApi.getStatsBuckets('chat', platform, channelId, signal),
        notifyApi.getStatsBuckets('rule', platform, channelId, signal),
        notifyApi.getStatsBuckets('keyword', platform, channelId, signal),
        notifyApi.listActivityLogs({ platform, limit: 100 }, signal),
      ]);
      return {
        overview,
        chats,
        ruleData,
        keywords,
        activity: activity.filter((row) => row.platform === platform && row.channelConfigId === channelId),
      };
    },
    ({ overview, chats, ruleData, keywords, activity }) => {
      overviewTotals.value = overview.totals;
      channelOverview.value = overview.channels;
      chatStats.value = chats;
      ruleStats.value = ruleData;
      keywordStats.value = keywords;
      failures.value = overview.failures;
      logs.value = activity;
    },
  );
async function loadStats(): Promise<void> {
  if (selectedChannel.value) await statsRequest.run();
}
function cancelScopedReads(): void {
  for (const request of Object.values(scopedReads)) request.cancel();
  statsRequest.cancel();
}
watch(
  [selectedPlatform, selectedChannelId],
  () => {
    cancelScopedReads();
    targets.value = [];
    allTargets.value = [];
    grants.value = [];
    rules.value = [];
    authCodes.value = [];
    logs.value = [];
    selectedRuleIds.value = [];
  },
  { flush: 'sync' },
);
onUnmounted(cancelScopedReads);

let loadGeneration: number = 0;
async function guardedLoad(loader: () => Promise<void>): Promise<void> {
  const generation: number = ++loadGeneration;
  loading.value = true;
  feedback.value = '';
  try {
    await loader();
  } catch (error: unknown) {
    if (generation !== loadGeneration) return;
    feedback.value = localizedError(error);
    feedbackTone.value = 'error';
  } finally {
    if (generation === loadGeneration) loading.value = false;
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
  const editingId: number | null = editingChannelId.value;
  const ok: boolean = await run(async () => {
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
  if (!(await requestConfirm(t('admin.ui.telegram.phase1.confirmDeleteChannel', { label: channel.label }))))
    return;
  await run(async () => {
    await notifyApi.deleteChannel(channel.platform, channel.id);
    if (editingChannelId.value === channel.id) resetChannelForm();
    if (selectedChannelId.value === channel.id) selectedChannelId.value = 0;
    await loadChannels();
    await loadScopedData();
  });
}

async function testChannel(channel: ChannelRow): Promise<void> {
  const key: string = `${channel.platform}:${channel.id}`;
  channelTestState.value = {
    ...channelTestState.value,
    [key]: { message: t('admin.ui.telegram.phase1.testing'), tone: 'pending' },
  };
  try {
    const result: Awaited<ReturnType<typeof notifyApi.testChannel>> = await notifyApi.testChannel(
      channel.platform,
      channel.id,
    );
    channelTestState.value = {
      ...channelTestState.value,
      [key]: {
        message: result.ok
          ? t('admin.ui.telegram.phase1.testOk')
          : t('admin.ui.telegram.phase1.testFailedShort'),
        tone: result.ok ? 'ok' : 'error',
      },
    };
  } catch (error: unknown) {
    channelTestState.value = {
      ...channelTestState.value,
      [key]: { message: localizedError(error), tone: 'error' },
    };
  }
}

async function addTargetsFromInput(): Promise<void> {
  const channel: typeof selectedChannel.value = selectedChannel.value;
  if (!channel || !targetInput.value.trim()) return;
  const ok: boolean = await run(async () => {
    const parsed: string[] = await notifyApi.parseTargets(
      selectedPlatform.value,
      normalizeList(targetInput.value),
    );
    for (const chatId of parsed) {
      await notifyApi.createTarget({
        platform: selectedPlatform.value,
        channelConfigId: channel.id,
        chatId,
        source: 'manual',
      });
    }
    await loadScopedData(['targets', 'allTargets']);
  }, t('admin.ui.telegram.phase1.saved'));
  if (ok) {
    targetModalOpen.value = false;
    targetInput.value = '';
  }
}

async function toggleTarget(target: TargetRow): Promise<void> {
  await run(async () => {
    await notifyApi.updateTarget(target.id, { enabled: target.enabled !== 1 });
    await loadScopedData(['targets', 'allTargets']);
  });
}

async function deleteTarget(target: TargetRow): Promise<void> {
  if (!(await requestConfirm(t('admin.ui.telegram.phase1.confirmDeleteTarget', { chat: target.chatId }))))
    return;
  await run(async () => {
    await notifyApi.deleteTarget(target.id);
    await loadScopedData(['targets', 'allTargets', 'rules']);
  });
}

async function addGrant(): Promise<void> {
  const channel: typeof selectedChannel.value = selectedChannel.value;
  if (!channel || !grantChatId.value.trim()) return;
  const ok: boolean = await run(async () => {
    await notifyApi.createGrant({
      platform: selectedPlatform.value,
      channelConfigId: channel.id,
      chatId: grantChatId.value.trim(),
      userId: grantUserId.value.trim(),
      level: grantLevel.value,
    });
    await loadScopedData(['grants']);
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
    await loadScopedData(['grants']);
  });
}

async function deleteGrant(grant: GrantRow): Promise<void> {
  if (
    !(await requestConfirm(
      t('admin.ui.telegram.phase1.confirmDeleteGrant', { chat: grantChatDisplay(grant) }),
    ))
  )
    return;
  await run(async () => {
    await notifyApi.deleteGrant(grant.id);
    await loadScopedData(['grants']);
  });
}

async function showGrantOverview(grant: GrantRow): Promise<void> {
  await run(async () => {
    whitelistOverview.value = await notifyApi.getGrantOverview(grant.id);
  });
}

async function createAuthCode(): Promise<void> {
  const ok: boolean = await run(async () => {
    const result: Awaited<ReturnType<typeof notifyApi.createAuthCode>> = await notifyApi.createAuthCode({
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
  if (!(await requestConfirm(t('admin.ui.telegram.phase1.confirmRevokeCode', { id: code.id })))) return;
  await run(async () => {
    await notifyApi.revokeAuthCode(code.id);
    await loadScopedData(['codes']);
  });
}

async function saveRule(): Promise<void> {
  const payload: notifyApi.RuleInput = rulePayload();
  if (!payload.destinations?.length) return;
  const ok: boolean = await run(async () => {
    await notifyApi.saveRule(editingRuleId.value, payload);
    await loadScopedData(['rules']);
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
  ruleDestinationSettings.value = Object.fromEntries(
    rule.destinations.map((destination) => [
      destination.targetId,
      {
        template: destination.template,
        throttleSec: String(destination.pushStrategy.throttleSec || ''),
        silentFrom: String(destination.pushStrategy.silentFrom || ''),
        silentTo: String(destination.pushStrategy.silentTo || ''),
        maxPerHour: String(destination.pushStrategy.maxPerHour || ''),
        enabled: destination.enabled === 1,
      },
    ]),
  );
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
    await loadScopedData(['rules']);
  });
}

async function deleteRule(rule: RuleRow): Promise<void> {
  const name: string = rule.name || rule.keywords.join('、');
  if (!(await requestConfirm(t('admin.ui.telegram.phase1.confirmDeleteRule', { name })))) return;
  await run(async () => {
    await notifyApi.deleteRule(rule.id);
    await loadScopedData(['rules']);
  });
}

async function batchRules(action: 'enable' | 'disable' | 'delete'): Promise<void> {
  if (!selectedRuleIds.value.length) return;
  if (
    action === 'delete' &&
    !(await requestConfirm(
      t('admin.ui.telegram.phase1.confirmBatchDelete', { count: selectedRuleIds.value.length }),
    ))
  )
    return;
  const ok: boolean = await run(async () => {
    await notifyApi.batchRules(action, selectedRuleIds.value);
    await loadScopedData(['rules']);
  });
  if (ok) selectedRuleIds.value = [];
}

function buildImportRows(): RuleImportRow[] {
  const channel: typeof selectedChannel.value = selectedChannel.value;
  if (!channel) return [];
  if (importInput.value.trim().startsWith('[')) {
    const parsed: unknown = JSON.parse(importInput.value);
    if (!Array.isArray(parsed)) throw new Error('导入 JSON 必须是数组');
    if (parsed.some((row: unknown) => typeof row !== 'object' || row === null || Array.isArray(row))) {
      throw new Error('导入 JSON 数组中的每一项必须是对象');
    }
    return parsed.map(
      (row: unknown) =>
        ({
          platform: selectedPlatform.value,
          channelConfigId: channel.id,
          ...(row as Record<string, unknown>),
        }) as RuleImportRow,
    );
  }
  return importInput.value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [chatId, name, keywords, matchType = 'contains']: string[] = line
        .split(',')
        .map((part) => part.trim());
      return {
        platform: selectedPlatform.value,
        channelConfigId: channel.id,
        chatId,
        name,
        keywords,
        matchType,
      };
    });
}

async function previewImport(): Promise<void> {
  await run(async () => {
    const rows: notifyApi.RuleImportRow[] = buildImportRows();
    importPreview.value = (await notifyApi.importRules(rows)).results ?? [];
  });
}

async function applyImport(): Promise<void> {
  const ok: boolean = await run(async () => {
    const rows: notifyApi.RuleImportRow[] = buildImportRows();
    importPreview.value = (await notifyApi.importRules(rows, true)).results ?? [];
    await loadScopedData(['rules']);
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
  await guardedLoad(section === 'stats' ? loadStats : loadScopedData);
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
          <option
            v-for="channel in currentChannels"
            :key="channel.platform + ':' + channel.id"
            :value="channel.id"
          >
            {{ channel.label }}
          </option>
        </select>
      </label>
      <button class="tg-btn ghost" :disabled="loading" @click="refreshAll">
        {{ $t('admin.ui.telegram.phase1.refresh') }}
      </button>
    </div>

    <div class="section-tabs" role="tablist" :aria-label="$t('admin.ui.telegram.phase1.title')">
      <button
        v-for="section in sections"
        :key="section.id"
        class="section-tab"
        role="tab"
        :aria-selected="activeSection === section.id"
        @click="activeSection = section.id"
      >
        {{ $t(section.labelKey) }}
      </button>
    </div>

    <ChannelSection
      v-if="activeSection === 'channels'"
      :channels="currentChannels"
      :platform="selectedPlatform"
      :busy="busy"
      :test-state="channelTestState"
      @create="openCreateChannel"
      @edit="openEditChannel"
      @test="testChannel"
      @toggle="toggleChannel"
      @delete="deleteChannel"
    />

    <TargetSection
      v-else-if="activeSection === 'targets'"
      :targets="targets"
      :heading="selectedChannel?.label || platformLabel(selectedPlatform)"
      :busy="busy"
      :chat-type-label="chatTypeLabel"
      @create="openTargetModal"
      @toggle="toggleTarget"
      @delete="deleteTarget"
    />

    <AccessSection
      v-else-if="activeSection === 'whitelist'"
      :heading="selectedChannel?.label || platformLabel(selectedPlatform)"
      :busy="busy"
      :grants="grants"
      :auth-codes="authCodes"
      :grant-display="grantChatDisplay"
      :overview="whitelistOverview"
      @create-code="openAuthCodeModal"
      @create-grant="openGrantModal"
      @revoke-code="revokeAuthCode"
      @update-level="updateGrantLevel"
      @show-overview="showGrantOverview"
      @toggle="toggleGrant"
      @delete="deleteGrant"
    />

    <RuleSection
      v-else-if="activeSection === 'rules'"
      v-model:selected-ids="selectedRuleIds"
      :heading="selectedChannel?.label || platformLabel(selectedPlatform)"
      :busy="busy"
      :rules="rules"
      :destination-label="destinationLabel"
      @create="openCreateRule"
      @import="openImportModal"
      @batch="batchRules"
      @edit="openEditRule"
      @toggle="toggleRule"
      @delete="deleteRule"
    />

    <StatsSection
      v-else
      :totals="overviewTotals"
      :channels="channelOverview"
      :chats="chatStats"
      :rules="ruleStats"
      :keywords="keywordStats"
      :failures="failures"
      :visible-failures="visibleFailures"
      :logs="logs"
      :visible-logs="visibleLogs"
    />

    <ModalDialog
      :open="channelModalOpen"
      :title="
        editingChannelId
          ? t('admin.ui.telegram.phase1.editChannelTitle')
          : t('admin.ui.telegram.phase1.createChannelTitle')
      "
      form-id="notify-channel-form"
      @close="closeChannelModal"
      @submit="saveChannel"
    >
      <div class="modal-form">
        <div class="row">
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.channelLabel') }}</span>
            <input
              v-model="channelLabel"
              class="tg-input"
              autocomplete="off"
              required
              :placeholder="$t('admin.ui.telegram.phase1.channelLabel')"
            />
          </label>
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.channelToken') }}</span>
            <input
              v-model="channelToken"
              class="tg-input"
              type="password"
              autocomplete="new-password"
              :required="!editingChannelId"
              :placeholder="
                editingChannelId
                  ? $t('admin.ui.telegram.phase1.channelTokenKeep')
                  : $t('admin.ui.telegram.phase1.channelToken')
              "
            />
          </label>
          <label v-if="selectedPlatform === 'discord'" class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.discordApplicationId') }}</span>
            <input
              v-model="channelApplicationId"
              class="tg-input"
              inputmode="numeric"
              autocomplete="off"
              :placeholder="$t('admin.ui.telegram.phase1.discordApplicationId')"
            />
          </label>
        </div>
        <div class="row">
          <label class="modal-field">
            <span class="modal-field-label">{{
              selectedPlatform === 'telegram'
                ? $t('admin.ui.telegram.phase1.telegramApiRoot')
                : $t('admin.ui.telegram.phase1.discordApiBase')
            }}</span>
            <input
              v-model="channelApiBase"
              class="tg-input"
              type="url"
              autocomplete="url"
              :placeholder="
                selectedPlatform === 'telegram'
                  ? $t('admin.ui.telegram.phase1.telegramApiRoot')
                  : $t('admin.ui.telegram.phase1.discordApiBase')
              "
            />
          </label>
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.defaultTarget') }}</span>
            <input
              v-model="channelDefaultTarget"
              class="tg-input"
              autocomplete="off"
              :placeholder="$t('admin.ui.telegram.phase1.defaultTarget')"
            />
            <small class="modal-field-hint">{{ $t('admin.ui.telegram.phase1.defaultTargetHint') }}</small>
          </label>
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.channelRemarks') }}</span>
            <input
              v-model="channelRemarks"
              class="tg-input"
              autocomplete="off"
              :placeholder="$t('admin.ui.telegram.phase1.channelRemarks')"
            />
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
        <div
          v-if="feedback"
          class="feedback modal-feedback"
          :class="feedbackTone"
          role="status"
          aria-live="polite"
        >
          {{ feedback }}
        </div>
        <button class="tg-btn ghost" type="button" @click="closeChannelModal">
          {{ editingChannelId ? $t('admin.ui.telegram.phase1.cancelEdit') : $t('common.close') }}
        </button>
        <button class="tg-btn" type="submit" form="notify-channel-form" :disabled="busy">
          {{
            editingChannelId
              ? $t('admin.ui.telegram.phase1.updateChannel')
              : $t('admin.ui.telegram.phase1.createChannel')
          }}
        </button>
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
          <input
            v-model="targetInput"
            class="tg-input wide"
            autocomplete="off"
            required
            :placeholder="$t('admin.ui.telegram.phase1.targetPlaceholder')"
          />
        </label>
      </div>
      <template #footer>
        <div
          v-if="feedback"
          class="feedback modal-feedback"
          :class="feedbackTone"
          role="status"
          aria-live="polite"
        >
          {{ feedback }}
        </div>
        <button class="tg-btn ghost" type="button" @click="closeTargetModal">{{ $t('common.close') }}</button>
        <button class="tg-btn" type="submit" form="notify-target-form" :disabled="busy">
          {{ $t('admin.ui.telegram.phase1.add') }}
        </button>
      </template>
    </ModalDialog>

    <ModalDialog
      :open="ruleModalOpen"
      :title="
        editingRuleId
          ? t('admin.ui.telegram.phase1.editRuleTitle')
          : t('admin.ui.telegram.phase1.createRuleTitle')
      "
      width="min(960px, 100%)"
      form-id="notify-rule-form"
      @close="closeRuleModal"
      @submit="saveRule"
    >
      <div class="modal-form">
        <fieldset class="source-picker destination-picker">
          <legend>{{ $t('admin.ui.telegram.phase1.deliveryDestinations') }}</legend>
          <label v-for="target in allTargets" :key="target.id" class="checkbox destination-option">
            <input
              v-model="ruleTargetIds"
              type="checkbox"
              :value="target.id"
              :disabled="target.enabled !== 1 && !ruleTargetIds.includes(target.id)"
            />
            <span>{{ targetLabel(target) }}</span>
          </label>
          <small v-if="!allTargets.length" class="source-error">{{
            $t('admin.ui.telegram.phase1.noTargets')
          }}</small>
          <small v-else-if="!ruleHasDestinations" class="source-error">{{
            $t('admin.ui.telegram.phase1.destinationRequired')
          }}</small>
          <small class="muted">{{ $t('admin.ui.telegram.phase1.destinationPolicyHint') }}</small>
        </fieldset>
        <section
          v-for="target in selectedRuleTargets"
          :key="target.id"
          class="source-picker destination-settings-card"
        >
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
            <textarea
              v-model="ruleDestinationSettings[target.id].template"
              class="tg-input wide"
              rows="2"
              :placeholder="$t('admin.ui.telegram.phase1.templatePlaceholder')"
            ></textarea>
          </label>
          <div class="row">
            <label class="modal-field"
              ><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.throttlePlaceholder') }}</span
              ><input
                v-model="ruleDestinationSettings[target.id].throttleSec"
                class="tg-input"
                type="number"
                min="0"
                :placeholder="$t('admin.ui.telegram.phase1.throttlePlaceholder')"
            /></label>
            <label class="modal-field"
              ><span class="modal-field-label">{{
                $t('admin.ui.telegram.phase1.silentFromPlaceholder')
              }}</span
              ><input
                v-model="ruleDestinationSettings[target.id].silentFrom"
                class="tg-input"
                type="time"
                :placeholder="$t('admin.ui.telegram.phase1.silentFromPlaceholder')"
            /></label>
            <label class="modal-field"
              ><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.silentToPlaceholder') }}</span
              ><input
                v-model="ruleDestinationSettings[target.id].silentTo"
                class="tg-input"
                type="time"
                :placeholder="$t('admin.ui.telegram.phase1.silentToPlaceholder')"
            /></label>
            <label class="modal-field"
              ><span class="modal-field-label">{{
                $t('admin.ui.telegram.phase1.maxPerHourPlaceholder')
              }}</span
              ><input
                v-model="ruleDestinationSettings[target.id].maxPerHour"
                class="tg-input"
                type="number"
                min="0"
                :placeholder="$t('admin.ui.telegram.phase1.maxPerHourPlaceholder')"
            /></label>
          </div>
        </section>
        <div class="row">
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.ruleName') }}</span>
            <input
              v-model="ruleName"
              class="tg-input"
              autocomplete="off"
              :placeholder="$t('admin.ui.telegram.phase1.ruleName')"
            />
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
          <textarea
            v-model="ruleKeywords"
            class="tg-input wide"
            rows="3"
            :placeholder="$t('admin.ui.telegram.phase1.keywordsPlaceholder')"
          ></textarea>
        </label>
        <small v-if="!ruleHasCondition" class="source-error">{{
          $t('admin.ui.telegram.phase1.ruleConditionRequired')
        }}</small>
        <fieldset class="source-picker">
          <legend>{{ $t('admin.ui.telegram.phase1.ingestSourcesTitle') }}</legend>
          <label v-for="option in ingestSourceOptions" :key="option.value" class="checkbox">
            <input v-model="ruleIngestSources" type="checkbox" :value="option.value" />
            <span>{{ $t(option.labelKey) }}</span>
          </label>
          <small v-if="ruleIngestSources.length === 0" class="source-error">{{
            $t('admin.ui.telegram.phase1.ingestSourcesRequired')
          }}</small>
        </fieldset>
        <div class="row">
          <label class="modal-field"
            ><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.accountsPlaceholder') }}</span
            ><input
              v-model="ruleAccounts"
              class="tg-input"
              autocomplete="off"
              :placeholder="$t('admin.ui.telegram.phase1.accountsPlaceholder')"
          /></label>
          <label class="modal-field"
            ><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.groupsPlaceholderNew') }}</span
            ><input
              v-model="ruleGroups"
              class="tg-input"
              autocomplete="off"
              :placeholder="$t('admin.ui.telegram.phase1.groupsPlaceholderNew')"
          /></label>
          <label class="modal-field"
            ><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.senderUidPlaceholder') }}</span
            ><input
              v-model="ruleSenderUids"
              class="tg-input"
              autocomplete="off"
              :placeholder="$t('admin.ui.telegram.phase1.senderUidPlaceholder')"
          /></label>
          <label class="modal-field"
            ><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.senderNamePlaceholder') }}</span
            ><input
              v-model="ruleSenderNames"
              class="tg-input"
              autocomplete="off"
              :placeholder="$t('admin.ui.telegram.phase1.senderNamePlaceholder')"
          /></label>
        </div>
        <small class="muted">{{ $t('admin.ui.telegram.phase1.conditionLogicHint') }}</small>
      </div>
      <template #footer>
        <div
          v-if="feedback"
          class="feedback modal-feedback"
          :class="feedbackTone"
          role="status"
          aria-live="polite"
        >
          {{ feedback }}
        </div>
        <button class="tg-btn ghost" type="button" @click="closeRuleModal">
          {{ editingRuleId ? $t('admin.ui.telegram.phase1.cancelEdit') : $t('common.close') }}
        </button>
        <button
          class="tg-btn"
          type="submit"
          form="notify-rule-form"
          :disabled="busy || ruleIngestSources.length === 0 || !ruleHasCondition || !ruleHasDestinations"
        >
          {{
            editingRuleId
              ? $t('admin.ui.telegram.phase1.updateRule')
              : $t('admin.ui.telegram.phase1.createRule')
          }}
        </button>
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
          <textarea
            v-model="importInput"
            class="tg-input wide"
            rows="5"
            required
            :placeholder="$t('admin.ui.telegram.phase1.importPlaceholder')"
          ></textarea>
        </label>
        <div v-if="importPreview.length" class="route-list">
          <div v-for="row in importPreview" :key="row.index" class="route-row">
            <span>#{{ row.index + 1 }} {{ row.chatId }} · {{ row.name || row.keywords.join('、') }}</span>
            <span>{{
              row.ok ? $t('admin.ui.telegram.phase1.previewOk') : $t('admin.ui.telegram.phase1.previewFailed')
            }}</span>
          </div>
        </div>
      </div>
      <template #footer>
        <div
          v-if="feedback"
          class="feedback modal-feedback"
          :class="feedbackTone"
          role="status"
          aria-live="polite"
        >
          {{ feedback }}
        </div>
        <button class="tg-btn ghost" type="button" @click="closeImportModal">{{ $t('common.close') }}</button>
        <button class="tg-btn ghost" type="button" :disabled="busy" @click="previewImport">
          {{ $t('admin.ui.telegram.phase1.previewImport') }}
        </button>
        <button class="tg-btn" type="submit" form="notify-import-form" :disabled="busy">
          {{ $t('admin.ui.telegram.phase1.applyImport') }}
        </button>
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
          <label class="modal-field"
            ><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.grantChat') }}</span
            ><input
              v-model="grantChatId"
              class="tg-input"
              autocomplete="off"
              required
              :placeholder="$t('admin.ui.telegram.phase1.grantChat')"
          /></label>
          <label class="modal-field"
            ><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.grantUser') }}</span
            ><input
              v-model="grantUserId"
              class="tg-input"
              autocomplete="off"
              :placeholder="$t('admin.ui.telegram.phase1.grantUser')"
          /></label>
          <label class="modal-field"
            ><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.accessLevel') }}</span
            ><select v-model="grantLevel" class="tg-input">
              <option value="viewer">{{ $t('admin.ui.telegram.phase1.levelViewer') }}</option>
              <option value="admin">{{ $t('admin.ui.telegram.phase1.levelAdmin') }}</option>
              <option value="owner">{{ $t('admin.ui.telegram.phase1.levelOwner') }}</option>
            </select></label
          >
        </div>
      </div>
      <template #footer>
        <div
          v-if="feedback"
          class="feedback modal-feedback"
          :class="feedbackTone"
          role="status"
          aria-live="polite"
        >
          {{ feedback }}
        </div>
        <button class="tg-btn ghost" type="button" @click="closeGrantModal">{{ $t('common.close') }}</button>
        <button class="tg-btn" type="submit" form="notify-grant-form" :disabled="busy">
          {{ $t('admin.ui.telegram.phase1.add') }}
        </button>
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
          <label class="modal-field"
            ><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.accessLevel') }}</span
            ><select v-model="authLevel" class="tg-input">
              <option value="viewer">{{ $t('admin.ui.telegram.phase1.levelViewer') }}</option>
              <option value="admin">{{ $t('admin.ui.telegram.phase1.levelAdmin') }}</option>
              <option value="owner">{{ $t('admin.ui.telegram.phase1.levelOwner') }}</option>
            </select></label
          >
          <label class="modal-field"
            ><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.maxUses') }}</span
            ><input v-model.number="authMaxUses" class="tg-input" type="number" min="1" step="1" required
          /></label>
          <label class="modal-field"
            ><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.expiresHours') }}</span
            ><input
              v-model.number="authExpiresHours"
              class="tg-input"
              type="number"
              min="1"
              step="1"
              required
          /></label>
        </div>
        <label class="modal-field"
          ><span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.codeNote') }}</span
          ><input
            v-model="authNote"
            class="tg-input wide"
            autocomplete="off"
            :placeholder="$t('admin.ui.telegram.phase1.codeNote')"
        /></label>
        <code v-if="authCode" class="generated-code">{{ authCode }}</code>
      </div>
      <template #footer>
        <div
          v-if="feedback"
          class="feedback modal-feedback"
          :class="feedbackTone"
          role="status"
          aria-live="polite"
        >
          {{ feedback }}
        </div>
        <button class="tg-btn ghost" type="button" @click="closeAuthCodeModal">
          {{ $t('common.close') }}
        </button>
        <button class="tg-btn" type="submit" form="notify-auth-code-form" :disabled="busy">
          {{ $t('admin.ui.telegram.phase1.generateCode') }}
        </button>
      </template>
    </ModalDialog>
  </section>
</template>
