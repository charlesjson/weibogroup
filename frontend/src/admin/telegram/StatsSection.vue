<script setup lang="ts">
import { computed } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import { formatNumber, formatPercent, formatTime } from '../../utils/format';
import {
  parseAlertPreview,
  type ChannelOverviewRow,
  type LogRow,
  type OverviewTotals,
  type PushJobRow,
  type StatsRow,
  type StatsTimeRange,
} from './model';
import { createNotificationLabels, formatStatsRatio, statsLabel, useNotifyCopy } from './labels';

const props = defineProps<{
  heading: string;
  timeRange: StatsTimeRange;
  totals: OverviewTotals;
  channels: ChannelOverviewRow[];
  channelLabelById: (platform: string, id: number) => string;
  chats: StatsRow[];
  rules: StatsRow[];
  keywords: StatsRow[];
  failures: Array<{ id: number; targetChat: string; status: string; lastError: string; updatedAt: number }>;
  visibleFailures: Array<{
    id: number;
    targetChat: string;
    status: string;
    lastError: string;
    updatedAt: number;
  }>;
  logs: LogRow[];
  visibleLogs: LogRow[];
  pushJobs: PushJobRow[];
  pushJobsLoaded: boolean;
  pushJobStatus: string;
  retryingJobId: number | null;
  subTab: 'overview' | 'jobs';
}>();

const emit = defineEmits<{
  'update:timeRange': [range: StatsTimeRange];
  'update:pushJobStatus': [status: string];
  'update:subTab': [tab: 'overview' | 'jobs'];
  retryJob: [job: PushJobRow];
}>();

const { t, locale }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const labels = createNotificationLabels(t, () => String(locale.value));
const { copy } = useNotifyCopy();

const alertPreviewByJobId = computed<Map<number, string>>(() => {
  const map = new Map<number, string>();
  for (const job of props.pushJobs) {
    if (job.alertJson) map.set(job.id, parseAlertPreview(job.alertJson));
  }
  return map;
});

const rangeOptions: Array<{ value: StatsTimeRange; key: 'range24h' | 'range7d' | 'range30d' | 'rangeAll' }> =
  [
    { value: '24h', key: 'range24h' },
    { value: '7d', key: 'range7d' },
    { value: '30d', key: 'range30d' },
    { value: 'all', key: 'rangeAll' },
  ];

const jobStatusOptions: Array<{
  value: string;
  key: 'jobStatusAll' | 'jobStatusQueued' | 'jobStatusSent' | 'jobStatusFailed' | 'jobStatusDead';
}> = [
  { value: '', key: 'jobStatusAll' },
  { value: 'queued', key: 'jobStatusQueued' },
  { value: 'sent', key: 'jobStatusSent' },
  { value: 'failed', key: 'jobStatusFailed' },
  { value: 'dead', key: 'jobStatusDead' },
];

function jobStatusPillClass(status: string): string {
  if (status === 'sent') return 'on';
  if (status === 'failed' || status === 'dead') return 'err';
  if (status === 'queued' || status === 'sending' || status === 'delivering') return 'warn';
  return 'off';
}

function canRetry(job: PushJobRow): boolean {
  return job.status === 'failed' || job.status === 'dead';
}
</script>

<template>
  <div class="entity-section">
    <header class="entity-section-head">
      <div class="entity-section-copy">
        <span class="entity-kicker">{{ heading }}</span>
        <h2>{{ $t('admin.ui.telegram.phase1.sections.stats') }}</h2>
        <p>{{ copy('statsDescription') }}</p>
      </div>
      <div class="entity-section-actions">
        <div class="segmented-control" role="group">
          <button
            v-for="opt in rangeOptions"
            :key="opt.value"
            type="button"
            class="seg-btn"
            :class="{ active: timeRange === opt.value }"
            @click="emit('update:timeRange', opt.value)"
          >
            {{ copy(opt.key) }}
          </button>
        </div>
      </div>
    </header>

    <div class="subtab-bar" role="tablist">
      <button
        type="button"
        role="tab"
        class="subtab-btn"
        :aria-selected="subTab === 'overview'"
        @click="emit('update:subTab', 'overview')"
      >
        {{ copy('statsTabOverview') }}
      </button>
      <button
        type="button"
        role="tab"
        class="subtab-btn"
        :aria-selected="subTab === 'jobs'"
        @click="emit('update:subTab', 'jobs')"
      >
        {{ copy('statsTabPushJobs') }}
        <span v-if="pushJobsLoaded" class="entity-count">{{ formatNumber(pushJobs.length) }}</span>
      </button>
    </div>

    <div v-if="subTab === 'overview'" class="stats-dashboard">
      <div class="stats-cards">
        <div class="stat-card">
          <span>{{ $t('admin.ui.telegram.phase1.totalHits') }}</span>
          <strong>{{ formatNumber(totals.hitCount) }}</strong>
        </div>
        <div class="stat-card">
          <span>{{ $t('admin.ui.telegram.phase1.totalPushes') }}</span>
          <strong>{{ formatNumber(totals.pushCount) }}</strong>
        </div>
        <div class="stat-card">
          <span>{{ $t('admin.ui.telegram.phase1.successRate') }}</span>
          <strong>{{ formatPercent(totals.successRate) }}</strong>
        </div>
        <div class="stat-card danger">
          <span>{{ $t('admin.ui.telegram.phase1.totalFailures') }}</span>
          <strong>{{ formatNumber(totals.failedCount) }}</strong>
        </div>
      </div>

      <div class="stats-panel channel-summary">
        <div class="stats-panel-title">{{ $t('admin.ui.telegram.phase1.overview') }}</div>
        <div v-if="!channels.length" class="empty empty-inline">
          {{ $t('admin.ui.telegram.phase1.noStats') }}
        </div>
        <div
          v-for="channel in channels"
          :key="channel.platform + ':' + channel.channelConfigId"
          class="metric-row"
        >
          <div class="metric-main">
            <strong>{{ props.channelLabelById(channel.platform, channel.channelConfigId) }}</strong>
            <span>
              {{ labels.platform(channel.platform) }} ·
              {{ $t('admin.ui.telegram.phase1.chatCountSummary', { count: channel.chatCount }) }} ·
              {{ $t('admin.ui.telegram.phase1.ruleCountSummary', { count: channel.ruleCount }) }}
            </span>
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
          <div v-if="!chats.length" class="empty empty-inline">
            {{ $t('admin.ui.telegram.phase1.noStats') }}
          </div>
          <div v-for="row in chats" :key="row.chatId" class="metric-row">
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
          <div v-if="!rules.length" class="empty empty-inline">
            {{ $t('admin.ui.telegram.phase1.noStats') }}
          </div>
          <div v-for="row in rules" :key="row.ruleId" class="metric-row">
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
          <div v-if="!keywords.length" class="empty empty-inline">
            {{ $t('admin.ui.telegram.phase1.noStats') }}
          </div>
          <div v-for="row in keywords" :key="row.keyword" class="metric-row">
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
          <div v-if="!visibleFailures.length" class="empty empty-inline">
            {{ $t('admin.ui.telegram.phase1.noFailures') }}
          </div>
          <div v-for="row in visibleFailures" :key="row.id" class="event-row">
            <div class="event-main">
              <strong>#{{ row.id }} · {{ row.targetChat }}</strong>
              <span>{{ row.lastError || labels.pushStatus(row.status) }}</span>
            </div>
            <time>{{ formatTime(row.updatedAt) }}</time>
          </div>
        </div>
        <div class="stats-panel event-panel">
          <div class="stats-panel-title">
            <span>{{ $t('admin.ui.telegram.phase1.activityStreams') }}</span>
            <small>{{ formatNumber(visibleLogs.length) }}/{{ formatNumber(logs.length) }}</small>
          </div>
          <div v-if="!visibleLogs.length" class="empty empty-inline">
            {{ $t('admin.ui.telegram.phase1.noLogs') }}
          </div>
          <div v-for="row in visibleLogs" :key="row.id" class="event-row">
            <div class="event-main">
              <strong>{{ labels.activityAction(row.action) }}</strong>
              <span>{{ labels.activityKind(row.kind) }} · {{ row.chatId || '-' }}</span>
            </div>
            <time>{{ formatTime(row.createdAt) }}</time>
          </div>
        </div>
      </div>
    </div>

    <div v-else class="push-jobs-panel">
      <div class="push-jobs-toolbar">
        <div class="segmented-control" role="group">
          <button
            v-for="opt in jobStatusOptions"
            :key="opt.value || 'all'"
            type="button"
            class="seg-btn"
            :class="{ active: pushJobStatus === opt.value }"
            @click="emit('update:pushJobStatus', opt.value)"
          >
            {{ copy(opt.key) }}
          </button>
        </div>
      </div>

      <div v-if="!pushJobs.length" class="empty">{{ copy('noPushJobs') }}</div>
      <div v-else class="entity-list push-jobs-list">
        <article v-for="job in pushJobs" :key="job.id" class="push-job-row">
          <div class="push-job-main">
            <div class="push-job-head">
              <span class="mono-value">#{{ job.id }}</span>
              <span class="state-pill" :class="jobStatusPillClass(job.status)">
                <i></i>{{ labels.pushStatus(job.status) }}
              </span>
              <strong class="mono-value">{{ job.targetChat }}</strong>
              <span v-if="job.ruleId" class="data-chip">Rule #{{ job.ruleId }}</span>
              <span class="muted">{{ copy('jobAttempts', { count: job.attempts }) }}</span>
              <time class="push-job-time">{{ formatTime(job.sentAt || job.updatedAt || job.createdAt) }}</time>
            </div>
            <div v-if="job.alertJson" class="push-job-preview">{{ alertPreviewByJobId.get(job.id) }}</div>
            <div v-if="job.lastError" class="push-job-error">{{ job.lastError }}</div>
          </div>
          <div class="push-job-actions">
            <button
              v-if="canRetry(job)"
              type="button"
              class="entity-action"
              :disabled="retryingJobId === job.id"
              @click="emit('retryJob', job)"
            >
              {{ retryingJobId === job.id ? copy('jobRetrying') : copy('jobRetry') }}
            </button>
          </div>
        </article>
      </div>
    </div>
  </div>
</template>
