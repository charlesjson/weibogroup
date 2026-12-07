<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import { requestConfirm } from '../confirm-dialog';
import { createLatestTask } from '../../utils/latest-task';
import { localizedError } from '../../utils/api';
import * as notifyApi from '../../api/notify';
import type { Account } from '../../types';
import {
  formatTargetDisplay,
  grantChatLabel,
  normalizeBotUsername,
  resolveChannelBotUsername,
  type AuthCodeRow,
  type ChannelOverviewRow,
  type ChannelRow,
  type GrantOverview,
  type GrantRow,
  type LogRow,
  type OverviewTotals,
  type PermissionLevel,
  type Platform,
  type PushJobRow,
  type RuleRow,
  type SectionId,
  type StatsRow,
  type StatsTimeRange,
  type TargetRow,
} from './model';
import SetupGuideStrip from './SetupGuideStrip.vue';
import ChannelSection, { type ChannelTestNotice } from './ChannelSection.vue';
import TargetSection, { type TargetTestNotice } from './TargetSection.vue';
import AccessSection from './AccessSection.vue';
import RuleSection from './RuleSection.vue';
import { createNotificationLabels, useNotifyCopy } from './labels';

const StatsSection = defineAsyncComponent(() => import('./StatsSection.vue'));
const ChannelModal = defineAsyncComponent(() => import('./ChannelModal.vue'));
const TargetModal = defineAsyncComponent(() => import('./TargetModal.vue'));
const GrantModal = defineAsyncComponent(() => import('./GrantModal.vue'));
const AuthCodeModal = defineAsyncComponent(() => import('./AuthCodeModal.vue'));
const RuleModal = defineAsyncComponent(() => import('./RuleModal.vue'));
const RuleImportModal = defineAsyncComponent(() => import('./RuleImportModal.vue'));

const props = withDefaults(defineProps<{ accounts?: Account[] }>(), {
  accounts: () => [],
});

const { t, locale }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const notificationLabels = createNotificationLabels(t, () => String(locale.value));
const { copy } = useNotifyCopy();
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
const channelsLoaded = ref<boolean>(false);
const allTargets = ref<TargetRow[]>([]);
const grants = ref<GrantRow[]>([]);
const rules = ref<RuleRow[]>([]);
const authCodes = ref<AuthCodeRow[]>([]);
const authCodesLoaded = ref<boolean>(false);
const logs = ref<LogRow[]>([]);
const pushJobs = ref<PushJobRow[]>([]);
const pushJobsLoaded = ref<boolean>(false);
const pushJobStatus = ref<string>('');
const retryingJobId = ref<number | null>(null);
const statsTimeRange = ref<StatsTimeRange>('all');
const statsSubTab = ref<'overview' | 'jobs'>('overview');

const loading = ref<boolean>(false);
const busy = ref<boolean>(false);
const feedback = ref<string>('');
const feedbackTone = ref<'error' | 'ok'>('error');

const channelTestState = ref<Record<string, ChannelTestNotice>>({});
const targetTestState = ref<Record<number, TargetTestNotice>>({});
const sessionAuthCodes = ref<Record<number, string>>({});
const selectedRuleIds = ref<number[]>([]);

const channelModalOpen = ref<boolean>(false);
const editingChannel = ref<ChannelRow | null>(null);
const channelModalTargets = ref<TargetRow[]>([]);
const targetModalOpen = ref<boolean>(false);
const grantModalOpen = ref<boolean>(false);
const authCodeModalOpen = ref<boolean>(false);
const ruleModalOpen = ref<boolean>(false);
const editingRule = ref<RuleRow | null>(null);
const importModalOpen = ref<boolean>(false);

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
const whitelistOverview = ref<GrantOverview | null>(null);

const visibleFailures = computed(() => failures.value.slice(0, 30));
const visibleLogs = computed<LogRow[]>(() => logs.value.slice(0, 30));

const currentChannels = computed<ChannelRow[]>(() =>
  selectedPlatform.value === 'telegram' ? telegramChannels.value : discordChannels.value,
);
const selectedChannel = computed<ChannelRow | null>(
  () =>
    currentChannels.value.find((row) => row.id === selectedChannelId.value) ??
    currentChannels.value[0] ??
    null,
);

const targets = computed<TargetRow[]>(() => {
  const channelId = selectedChannel.value?.id;
  if (!channelId) return [];
  return allTargets.value.filter((target) => target.channelConfigId === channelId);
});

const targetById = computed<Map<number, TargetRow>>(() => {
  const map = new Map<number, TargetRow>();
  for (const target of allTargets.value) map.set(target.id, target);
  return map;
});

const channelLabelByIdMap = computed<Map<string, string>>(() => {
  const map = new Map<string, string>();
  for (const channel of telegramChannels.value) map.set(`telegram:${channel.id}`, channel.label);
  for (const channel of discordChannels.value) map.set(`discord:${channel.id}`, channel.label);
  return map;
});

const selectedChannelBotUsername = computed<string>(() => {
  const ch = selectedChannel.value;
  return resolveChannelBotUsername(
    ch,
    ch ? channelTestState.value[`${ch.platform}:${ch.id}`]?.botUsername : undefined,
  );
});

const privateTargetsForModal = computed<TargetRow[]>(() => {
  const source = channelModalTargets.value.length ? channelModalTargets.value : targets.value;
  return source.filter((target) => target.chatType === 'user' || target.chatType === 'private');
});

const selectedChannelOverview = computed<ChannelOverviewRow | undefined>(() => {
  const ch = selectedChannel.value;
  if (!ch) return undefined;
  return channelOverview.value.find(
    (row) => row.platform === ch.platform && row.channelConfigId === ch.id,
  );
});

const setupStatus = computed(() => {
  const overview = selectedChannelOverview.value;
  const hasChannel = currentChannels.value.some((c) => c.enabled === 1);
  const hasTarget = targets.value.some((target) => target.enabled === 1) || (overview?.chatCount ?? 0) > 0;
  const hasBinding = grants.value.length > 0 || hasTarget;
  const hasRule = rules.value.length > 0 || (overview?.ruleCount ?? 0) > 0;
  return { hasChannel, hasBinding, hasTarget, hasRule };
});

function channelLabelById(platform: string, id: number): string {
  return channelLabelByIdMap.value.get(`${platform}:${id}`) || `${platformLabel(platform)} #${id}`;
}

function channelLabelForTarget(target: TargetRow): string {
  return (
    channelLabelByIdMap.value.get(`${target.platform}:${target.channelConfigId}`) ||
    `Bot #${target.channelConfigId}`
  );
}

function targetLabel(target: TargetRow): string {
  return `${channelLabelForTarget(target)} → ${formatTargetDisplay(target)}`;
}

function destinationLabel(destination: RuleRow['destinations'][number]): string {
  const target = targetById.value.get(destination.targetId);
  if (target) return targetLabel(target);
  const label = channelLabelByIdMap.value.get(`${destination.platform}:${destination.channelConfigId}`);
  return `${label || `Bot #${destination.channelConfigId}`} → ${destination.targetChat}`;
}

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

function statsRangeParams(): { from?: number; to?: number } {
  if (statsTimeRange.value === 'all') return {};
  const now = Math.floor(Date.now() / 1000);
  const seconds =
    statsTimeRange.value === '24h'
      ? 24 * 3600
      : statsTimeRange.value === '7d'
        ? 7 * 24 * 3600
        : 30 * 24 * 3600;
  return { from: now - seconds, to: now };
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

const channelsRequest = createLatestTask({
  load: async (signal) => {
    const [telegramData, discordData] = await Promise.all([
      notifyApi.listChannels('telegram', signal),
      notifyApi.listChannels('discord', signal),
    ]);
    return { telegramData, discordData };
  },
  commit: ({ telegramData, discordData }) => {
    telegramChannels.value = telegramData;
    discordChannels.value = discordData;
    channelsLoaded.value = true;
    if (!currentChannels.value.some((row) => row.id === selectedChannelId.value)) {
      selectedChannelId.value = currentChannels.value[0]?.id ?? 0;
    }
  },
  error: (error) => {
    refreshFailed = true;
    feedback.value = localizedError(error);
    feedbackTone.value = 'error';
  },
});

async function loadChannels(): Promise<void> {
  await channelsRequest.run();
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
    const ids = new Set(value.map((row) => row.id));
    selectedRuleIds.value = selectedRuleIds.value.filter((id) => ids.has(id));
  }),
  codes: scopedRead(
    (_platform, _id, signal) => notifyApi.listAuthCodes(signal),
    (value) => {
      authCodes.value = value;
      authCodesLoaded.value = true;
    },
  ),
  overviewSummary: scopedRead(
    (platform, channelId, signal) => notifyApi.getStatsOverview(platform, channelId, { signal }),
    (overview) => {
      channelOverview.value = overview.channels;
    },
  ),
} satisfies Record<string, ReturnType<typeof scopedRead>>;

type ScopedRead = keyof typeof scopedReads;
const sectionReads: Record<SectionId, ScopedRead[]> = {
  channels: ['overviewSummary'],
  targets: ['allTargets'],
  whitelist: ['allTargets', 'grants', 'codes'],
  rules: ['allTargets', 'rules'],
  stats: [],
};

async function loadScopedData(parts?: ScopedRead[], forceCodes = false): Promise<void> {
  if (!selectedChannel.value) return;
  const targetsToRun =
    parts ??
    sectionReads[activeSection.value].filter((part) => forceCodes || part !== 'codes' || !authCodesLoaded.value);
  await Promise.all(targetsToRun.map((part) => scopedReads[part].run()));
}

const statsRequest = scopedRead(
  async (platform, channelId, signal) => {
    const range = statsRangeParams();
    const [overview, chats, ruleData, keywords, activity] = await Promise.all([
      notifyApi.getStatsOverview(platform, channelId, { ...range, signal }),
      notifyApi.getStatsBuckets('chat', platform, channelId, { ...range, signal }),
      notifyApi.getStatsBuckets('rule', platform, channelId, { ...range, signal }),
      notifyApi.getStatsBuckets('keyword', platform, channelId, { ...range, signal }),
      notifyApi.listActivityLogs({ platform, channelId, ...range, limit: 100 }, signal),
    ]);
    return { overview, chats, ruleData, keywords, activity };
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

const statsOverviewRequest = scopedRead(
  (platform, channelId, signal) =>
    notifyApi.getStatsOverview(platform, channelId, { ...statsRangeParams(), signal }),
  (overview) => {
    overviewTotals.value = overview.totals;
    channelOverview.value = overview.channels;
    failures.value = overview.failures;
  },
);

const pushJobsRequest = scopedRead(
  (platform, channelId, signal) =>
    notifyApi.listPushJobs(
      {
        platform,
        channelId,
        status: pushJobStatus.value || undefined,
        limit: 50,
      },
      signal,
    ),
  (jobs) => {
    pushJobs.value = jobs;
    pushJobsLoaded.value = true;
  },
);

async function loadStats(): Promise<void> {
  if (!selectedChannel.value) return;
  const tasks: Promise<void>[] = [statsRequest.run()];
  if (statsSubTab.value === 'jobs') tasks.push(pushJobsRequest.run());
  await Promise.all(tasks);
}

let channelModalTargetsController: AbortController | null = null;
let grantOverviewController: AbortController | null = null;

function abortChannelModalTargets(): void {
  channelModalTargetsController?.abort();
  channelModalTargetsController = null;
}

function abortGrantOverview(): void {
  grantOverviewController?.abort();
  grantOverviewController = null;
}

function closeGrantOverview(): void {
  abortGrantOverview();
  whitelistOverview.value = null;
}

function cancelScopedReads(): void {
  for (const request of Object.values(scopedReads)) request.cancel();
  statsRequest.cancel();
  statsOverviewRequest.cancel();
  pushJobsRequest.cancel();
  abortGrantOverview();
}

watch(
  [selectedPlatform, selectedChannelId],
  ([platform], [prevPlatform]) => {
    cancelScopedReads();
    if (platform !== prevPlatform) {
      allTargets.value = [];
      channelOverview.value = [];
    }
    grants.value = [];
    rules.value = [];
    logs.value = [];
    pushJobs.value = [];
    pushJobsLoaded.value = false;
    overviewTotals.value = {
      pushCount: 0,
      hitCount: 0,
      sentCount: 0,
      failedCount: 0,
      successRate: 1,
    };
    chatStats.value = [];
    ruleStats.value = [];
    keywordStats.value = [];
    failures.value = [];
    selectedRuleIds.value = [];
    targetTestState.value = {};
  },
  { flush: 'sync' },
);
onUnmounted(() => {
  channelsRequest.cancel();
  abortChannelModalTargets();
  cancelScopedReads();
});

let loadGeneration: number = 0;
async function guardedLoad(loader: () => Promise<void>): Promise<void> {
  const generation = ++loadGeneration;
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
    await loadScopedData(undefined, true);
    if (activeSection.value === 'stats') await loadStats();
  });
}

async function onChannelSelected(): Promise<void> {
  closeGrantOverview();
  selectedRuleIds.value = [];
  await guardedLoad(async () => {
    await loadScopedData();
    if (activeSection.value === 'stats') await loadStats();
  });
}

async function onTimeRangeChange(range: StatsTimeRange): Promise<void> {
  statsTimeRange.value = range;
  await guardedLoad(async () => {
    if (selectedChannel.value) await statsRequest.run();
  });
}

async function onStatsSubTabChange(tab: 'overview' | 'jobs'): Promise<void> {
  statsSubTab.value = tab;
  if (tab === 'jobs' && selectedChannel.value && !pushJobsLoaded.value) {
    await pushJobsRequest.run();
  }
}

async function onPushJobStatusChange(status: string): Promise<void> {
  pushJobStatus.value = status;
  if (selectedChannel.value) await pushJobsRequest.run();
}

async function retryPushJob(job: PushJobRow): Promise<void> {
  const expectedPlatform = selectedPlatform.value;
  const expectedChannelId = selectedChannelId.value;
  retryingJobId.value = job.id;
  try {
    await notifyApi.retryPushJob(job.id);
    if (selectedPlatform.value !== expectedPlatform || selectedChannelId.value !== expectedChannelId) return;
    feedback.value = copy('jobRetriedOk', { id: job.id });
    feedbackTone.value = 'ok';
    if (selectedChannel.value) {
      await Promise.all([pushJobsRequest.run(), statsOverviewRequest.run()]);
    }
  } catch (error: unknown) {
    if (selectedPlatform.value !== expectedPlatform || selectedChannelId.value !== expectedChannelId) return;
    feedback.value = localizedError(error);
    feedbackTone.value = 'error';
  } finally {
    retryingJobId.value = null;
  }
}

function openCreateChannel(): void {
  abortChannelModalTargets();
  editingChannel.value = null;
  channelModalTargets.value = [];
  channelModalOpen.value = true;
}

async function openEditChannel(channel: ChannelRow): Promise<void> {
  abortChannelModalTargets();
  const controller = new AbortController();
  channelModalTargetsController = controller;
  editingChannel.value = channel;
  channelModalTargets.value = [];
  channelModalOpen.value = true;
  try {
    const list = await notifyApi.listTargets(channel.platform, channel.id, controller.signal);
    if (
      !controller.signal.aborted &&
      editingChannel.value?.id === channel.id &&
      editingChannel.value?.platform === channel.platform
    ) {
      channelModalTargets.value = list;
    }
  } catch {
    if (!controller.signal.aborted) {
      channelModalTargets.value = [];
    }
  } finally {
    if (channelModalTargetsController === controller) {
      channelModalTargetsController = null;
    }
  }
}

function closeChannelModal(): void {
  abortChannelModalTargets();
  channelModalOpen.value = false;
  editingChannel.value = null;
}

async function onChannelSaved(): Promise<void> {
  closeChannelModal();
  await run(async () => {
    await loadChannels();
    await loadScopedData();
  }, t('admin.ui.telegram.phase1.saved'));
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
    if (editingChannel.value?.id === channel.id) closeChannelModal();
    if (selectedChannelId.value === channel.id) selectedChannelId.value = 0;
    await loadChannels();
    await loadScopedData();
  });
}

async function testChannel(channel: ChannelRow): Promise<void> {
  const key = `${channel.platform}:${channel.id}`;
  channelTestState.value = {
    ...channelTestState.value,
    [key]: { message: t('admin.ui.telegram.phase1.testing'), tone: 'pending' },
  };
  try {
    const result = await notifyApi.testChannel(channel.platform, channel.id);
    if (result.ok) {
      const handle = normalizeBotUsername(result.botUsername);
      const identityParts: string[] = [];
      if (handle) identityParts.push(`@${handle}`);
      if (result.botName) identityParts.push(`(${result.botName})`);
      const message = identityParts.length
        ? `${t('admin.ui.telegram.phase1.testOk')} · ${identityParts.join(' ')}`
        : t('admin.ui.telegram.phase1.testOk');
      channelTestState.value = {
        ...channelTestState.value,
        [key]: {
          message,
          tone: 'ok',
          botUsername: handle || undefined,
          botName: result.botName,
        },
      };
    } else {
      const detail = result.error || result.reason;
      const message = detail
        ? `${t('admin.ui.telegram.phase1.testFailedShort')}：${detail}`
        : t('admin.ui.telegram.phase1.testFailedShort');
      channelTestState.value = {
        ...channelTestState.value,
        [key]: { message, tone: 'error' },
      };
    }
  } catch (error: unknown) {
    channelTestState.value = {
      ...channelTestState.value,
      [key]: { message: localizedError(error), tone: 'error' },
    };
  }
}

async function onTargetSaved(): Promise<void> {
  targetModalOpen.value = false;
  await run(async () => {
    await loadScopedData(['allTargets']);
  }, t('admin.ui.telegram.phase1.saved'));
}

async function toggleTarget(target: TargetRow): Promise<void> {
  await run(async () => {
    await notifyApi.updateTarget(target.id, { enabled: target.enabled !== 1 });
    await loadScopedData(['allTargets']);
  });
}

async function renameTarget(target: TargetRow, displayName: string): Promise<void> {
  await run(async () => {
    await notifyApi.updateTarget(target.id, { displayName });
    await loadScopedData(['allTargets']);
  }, t('admin.ui.telegram.phase1.saved'));
}

async function testTarget(target: TargetRow): Promise<void> {
  const expectedPlatform = selectedPlatform.value;
  const expectedChannelId = selectedChannelId.value;
  targetTestState.value = {
    ...targetTestState.value,
    [target.id]: { message: copy('targetTesting'), tone: 'pending' },
  };
  try {
    const result = await notifyApi.testTarget(target.id);
    if (selectedPlatform.value !== expectedPlatform || selectedChannelId.value !== expectedChannelId) return;
    if (result.ok) {
      const msg = result.messageId
        ? copy('targetTestOkWithId', { id: result.messageId })
        : copy('targetTestOk');
      targetTestState.value = {
        ...targetTestState.value,
        [target.id]: { message: msg, tone: 'ok' },
      };
    } else {
      const detail = result.error || result.reason;
      targetTestState.value = {
        ...targetTestState.value,
        [target.id]: {
          message: detail ? `${copy('targetTestFailed')}：${detail}` : copy('targetTestFailed'),
          tone: 'error',
        },
      };
    }
  } catch (error: unknown) {
    if (selectedPlatform.value !== expectedPlatform || selectedChannelId.value !== expectedChannelId) return;
    targetTestState.value = {
      ...targetTestState.value,
      [target.id]: { message: localizedError(error), tone: 'error' },
    };
  }
}

async function deleteTarget(target: TargetRow): Promise<void> {
  if (!(await requestConfirm(t('admin.ui.telegram.phase1.confirmDeleteTarget', { chat: target.chatId }))))
    return;
  await run(async () => {
    await notifyApi.deleteTarget(target.id);
    await loadScopedData(['allTargets', 'rules']);
  });
}

async function onGrantSaved(): Promise<void> {
  grantModalOpen.value = false;
  await run(async () => {
    await loadScopedData(['grants']);
  }, t('admin.ui.telegram.phase1.saved'));
}

function isPermissionLevel(value: string): value is PermissionLevel {
  return value === 'owner' || value === 'admin' || value === 'viewer';
}

async function updateGrantLevel(grant: GrantRow, level: string): Promise<void> {
  if (!isPermissionLevel(level)) return;
  await run(async () => {
    await notifyApi.updateGrant(grant.id, { level });
    await loadScopedData(['grants']);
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
    if (whitelistOverview.value?.grant?.id === grant.id) closeGrantOverview();
    await loadScopedData(['grants']);
  });
}

async function showGrantOverview(grant: GrantRow): Promise<void> {
  abortGrantOverview();
  const controller = new AbortController();
  grantOverviewController = controller;
  busy.value = true;
  try {
    const overview = await notifyApi.getGrantOverview(grant.id, controller.signal);
    if (!controller.signal.aborted) {
      whitelistOverview.value = overview;
    }
  } catch (error: unknown) {
    if (!controller.signal.aborted) {
      feedback.value = localizedError(error);
      feedbackTone.value = 'error';
    }
  } finally {
    if (grantOverviewController === controller) {
      grantOverviewController = null;
      busy.value = false;
    }
  }
}

async function onAuthCodeCreated(payload: { id?: number; code: string }): Promise<void> {
  if (payload.id && payload.code) {
    sessionAuthCodes.value = {
      ...sessionAuthCodes.value,
      [payload.id]: payload.code,
    };
  }
  await loadScopedData(['codes']);
}

async function revokeAuthCode(code: AuthCodeRow): Promise<void> {
  if (!(await requestConfirm(t('admin.ui.telegram.phase1.confirmRevokeCode', { id: code.id })))) return;
  await run(async () => {
    await notifyApi.revokeAuthCode(code.id);
    await loadScopedData(['codes']);
  });
}

function openCreateRule(): void {
  editingRule.value = null;
  ruleModalOpen.value = true;
}

function openEditRule(rule: RuleRow): void {
  editingRule.value = rule;
  ruleModalOpen.value = true;
}

function closeRuleModal(): void {
  ruleModalOpen.value = false;
  editingRule.value = null;
}

async function onRuleSaved(): Promise<void> {
  closeRuleModal();
  await run(async () => {
    await loadScopedData(['rules']);
  }, t('admin.ui.telegram.phase1.saved'));
}

async function onRulesImported(): Promise<void> {
  importModalOpen.value = false;
  await run(async () => {
    await loadScopedData(['rules']);
  }, t('admin.ui.telegram.phase1.saved'));
}

async function toggleRule(rule: RuleRow): Promise<void> {
  await run(async () => {
    await notifyApi.updateRule(rule.id, { enabled: rule.enabled !== 1 });
    await loadScopedData(['rules']);
  });
}

async function deleteRule(rule: RuleRow): Promise<void> {
  const name = rule.name || rule.keywords.join('、');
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
  const ok = await run(async () => {
    await notifyApi.batchRules(action, selectedRuleIds.value);
    await loadScopedData(['rules']);
  });
  if (ok) selectedRuleIds.value = [];
}

let skipNextSectionLoad = false;

async function onSetupAction(step: 1 | 2 | 3 | 4): Promise<void> {
  if (step === 1) {
    activeSection.value = 'channels';
    if (!currentChannels.value.length) openCreateChannel();
  } else if (step === 2) {
    activeSection.value = 'whitelist';
    authCodeModalOpen.value = true;
  } else if (step === 3) {
    activeSection.value = 'targets';
    targetModalOpen.value = true;
  } else if (step === 4) {
    if (activeSection.value !== 'rules') {
      skipNextSectionLoad = true;
      activeSection.value = 'rules';
      await nextTick();
      skipNextSectionLoad = false;
      await guardedLoad(() => loadScopedData(sectionReads.rules));
    }
    openCreateRule();
  }
}

watch(selectedPlatform, async () => {
  selectedChannelId.value = currentChannels.value[0]?.id ?? 0;
  selectedRuleIds.value = [];
  closeGrantOverview();
  closeChannelModal();
  targetModalOpen.value = false;
  closeRuleModal();
  importModalOpen.value = false;
  grantModalOpen.value = false;
  authCodeModalOpen.value = false;
  await guardedLoad(async () => {
    if (!channelsLoaded.value) await loadChannels();
    await loadScopedData();
    if (activeSection.value === 'stats') await loadStats();
  });
});

watch(activeSection, async (section) => {
  if (skipNextSectionLoad) {
    skipNextSectionLoad = false;
    return;
  }
  await guardedLoad(section === 'stats' ? loadStats : loadScopedData);
});

onMounted(refreshAll);
</script>

<template>
  <section class="panel">
    <div class="panel-title">{{ $t('admin.ui.telegram.phase1.title') }}</div>
    <div v-if="feedback" class="feedback" :class="feedbackTone" role="status" aria-live="polite">
      {{ feedback }}
    </div>

    <div class="row channel-toolbar">
      <label class="modal-field top-filter">
        <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.platform') }}</span>
        <select v-model="selectedPlatform" class="tg-input">
          <option value="telegram">Telegram</option>
          <option value="discord">Discord</option>
        </select>
      </label>

      <label
        v-if="activeSection !== 'channels' && currentChannels.length > 0"
        class="modal-field top-filter"
      >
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

      <div
        v-else-if="activeSection !== 'channels' && !currentChannels.length"
        class="channel-empty-hint"
      >
        <span>{{ copy('noChannelPrompt') }}</span>
        <button type="button" class="mini-link" @click="activeSection = 'channels'">
          {{ copy('step1ActionAlt') }}
        </button>
      </div>

      <button class="tg-btn ghost" :disabled="loading" @click="refreshAll">
        {{ $t('admin.ui.telegram.phase1.refresh') }}
      </button>
    </div>

    <SetupGuideStrip
      :has-channel="setupStatus.hasChannel"
      :has-binding="setupStatus.hasBinding"
      :has-target="setupStatus.hasTarget"
      :has-rule="setupStatus.hasRule"
      @action="onSetupAction"
    />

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
      :test-state="targetTestState"
      @create="targetModalOpen = true"
      @toggle="toggleTarget"
      @delete="deleteTarget"
      @test="testTarget"
      @rename="renameTarget"
    />

    <AccessSection
      v-else-if="activeSection === 'whitelist'"
      :heading="selectedChannel?.label || platformLabel(selectedPlatform)"
      :busy="busy"
      :grants="grants"
      :auth-codes="authCodes"
      :session-codes="sessionAuthCodes"
      :bot-username="selectedChannelBotUsername"
      :grant-display="grantChatDisplay"
      :overview="whitelistOverview"
      @create-code="authCodeModalOpen = true"
      @create-grant="grantModalOpen = true"
      @revoke-code="revokeAuthCode"
      @update-level="updateGrantLevel"
      @show-overview="showGrantOverview"
      @close-overview="closeGrantOverview"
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
      @import="importModalOpen = true"
      @batch="batchRules"
      @edit="openEditRule"
      @toggle="toggleRule"
      @delete="deleteRule"
    />

    <StatsSection
      v-else
      :heading="selectedChannel?.label || platformLabel(selectedPlatform)"
      :time-range="statsTimeRange"
      :sub-tab="statsSubTab"
      :totals="overviewTotals"
      :channels="channelOverview"
      :channel-label-by-id="channelLabelById"
      :chats="chatStats"
      :rules="ruleStats"
      :keywords="keywordStats"
      :failures="failures"
      :visible-failures="visibleFailures"
      :logs="logs"
      :visible-logs="visibleLogs"
      :push-jobs="pushJobs"
      :push-jobs-loaded="pushJobsLoaded"
      :push-job-status="pushJobStatus"
      :retrying-job-id="retryingJobId"
      @update:time-range="onTimeRangeChange"
      @update:sub-tab="onStatsSubTabChange"
      @update:push-job-status="onPushJobStatusChange"
      @retry-job="retryPushJob"
    />

    <ChannelModal
      v-if="channelModalOpen"
      :open="channelModalOpen"
      :platform="selectedPlatform"
      :editing-channel="editingChannel"
      :private-targets="privateTargetsForModal"
      @close="closeChannelModal"
      @saved="onChannelSaved"
    />

    <TargetModal
      v-if="targetModalOpen"
      :open="targetModalOpen"
      :platform="selectedPlatform"
      :channel-id="selectedChannel?.id ?? 0"
      @close="targetModalOpen = false"
      @saved="onTargetSaved"
    />

    <RuleModal
      v-if="ruleModalOpen"
      :open="ruleModalOpen"
      :platform="selectedPlatform"
      :editing-rule="editingRule"
      :targets="targets"
      :all-targets="allTargets"
      :accounts="props.accounts"
      :target-label="targetLabel"
      @close="closeRuleModal"
      @saved="onRuleSaved"
    />

    <RuleImportModal
      v-if="importModalOpen"
      :open="importModalOpen"
      :platform="selectedPlatform"
      :channel-id="selectedChannel?.id ?? 0"
      @close="importModalOpen = false"
      @imported="onRulesImported"
    />

    <GrantModal
      v-if="grantModalOpen"
      :open="grantModalOpen"
      :platform="selectedPlatform"
      :channel-id="selectedChannel?.id ?? 0"
      :targets="targets"
      @close="grantModalOpen = false"
      @saved="onGrantSaved"
    />

    <AuthCodeModal
      v-if="authCodeModalOpen"
      :open="authCodeModalOpen"
      :bot-username="selectedChannelBotUsername"
      @close="authCodeModalOpen = false"
      @created="onAuthCodeCreated"
    />
  </section>
</template>
