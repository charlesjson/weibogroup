<script setup lang="ts">
import { useI18n, type Composer } from 'vue-i18n';
import { formatNumber, formatPercent, formatTime } from '../../utils/format';
import type { ChannelOverviewRow, LogRow, OverviewTotals, StatsRow } from './model';
import { createNotificationLabels, formatStatsRatio, statsLabel } from './labels';

defineProps<{
  totals: OverviewTotals;
  channels: ChannelOverviewRow[];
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
}>();
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const labels: ReturnType<typeof createNotificationLabels> = createNotificationLabels(t);
</script>

<template>
  <div class="editor-grid">
    <label class="field-label">{{ $t('admin.ui.telegram.phase1.sections.stats') }}</label>
    <div class="field-body">
      <div class="stats-dashboard">
        <div class="stats-cards">
          <div class="stat-card">
            <span>{{ $t('admin.ui.telegram.phase1.totalHits') }}</span
            ><strong>{{ formatNumber(totals.hitCount) }}</strong>
          </div>
          <div class="stat-card">
            <span>{{ $t('admin.ui.telegram.phase1.totalPushes') }}</span
            ><strong>{{ formatNumber(totals.pushCount) }}</strong>
          </div>
          <div class="stat-card">
            <span>{{ $t('admin.ui.telegram.phase1.successRate') }}</span
            ><strong>{{ formatPercent(totals.successRate) }}</strong>
          </div>
          <div class="stat-card danger">
            <span>{{ $t('admin.ui.telegram.phase1.totalFailures') }}</span
            ><strong>{{ formatNumber(totals.failedCount) }}</strong>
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
              <strong
                >{{ labels.platform(channel.platform) }} #{{ formatNumber(channel.channelConfigId) }}</strong
              >
              <span
                >{{ $t('admin.ui.telegram.phase1.chatCountSummary', { count: channel.chatCount }) }} ·
                {{ $t('admin.ui.telegram.phase1.ruleCountSummary', { count: channel.ruleCount }) }}</span
              >
            </div>
            <div class="metric-values">
              <strong>{{ formatStatsRatio(channel) }}</strong
              ><span>{{ formatPercent(channel.successRate) }}</span>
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
                <strong>{{ statsLabel(row, '-') }}</strong
                ><span v-if="row.displayName && row.chatId">{{ row.chatId }}</span>
              </div>
              <div class="metric-values">
                <strong>{{ formatStatsRatio(row) }}</strong
                ><span>{{ formatPercent(row.successRate) }}</span>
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
                <strong>{{ formatStatsRatio(row) }}</strong
                ><span>{{ formatPercent(row.successRate) }}</span>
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
                <strong>{{ formatStatsRatio(row) }}</strong
                ><span>{{ formatPercent(row.successRate) }}</span>
              </div>
            </div>
          </div>
        </div>

        <div class="events-grid">
          <div class="stats-panel event-panel">
            <div class="stats-panel-title">
              <span>{{ $t('admin.ui.telegram.phase1.failureList') }}</span
              ><small>{{ formatNumber(visibleFailures.length) }}/{{ formatNumber(failures.length) }}</small>
            </div>
            <div v-if="!visibleFailures.length" class="empty empty-inline">
              {{ $t('admin.ui.telegram.phase1.noFailures') }}
            </div>
            <div v-for="row in visibleFailures" :key="row.id" class="event-row">
              <div class="event-main">
                <strong>#{{ row.id }} · {{ row.targetChat }}</strong
                ><span>{{ row.lastError || labels.pushStatus(row.status) }}</span>
              </div>
              <time>{{ formatTime(row.updatedAt) }}</time>
            </div>
          </div>
          <div class="stats-panel event-panel">
            <div class="stats-panel-title">
              <span>{{ $t('admin.ui.telegram.phase1.activityStreams') }}</span
              ><small>{{ formatNumber(visibleLogs.length) }}/{{ formatNumber(logs.length) }}</small>
            </div>
            <div v-if="!visibleLogs.length" class="empty empty-inline">
              {{ $t('admin.ui.telegram.phase1.noLogs') }}
            </div>
            <div v-for="row in visibleLogs" :key="row.id" class="event-row">
              <div class="event-main">
                <strong>{{ labels.activityAction(row.action) }}</strong
                ><span>{{ labels.activityKind(row.kind) }} · {{ row.chatId || '-' }}</span>
              </div>
              <time>{{ formatTime(row.createdAt) }}</time>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
