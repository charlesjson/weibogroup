<script setup lang="ts">
import { ref, watch, onMounted, onUnmounted } from 'vue';
import { createLatestTask } from '../utils/latest-task';
import { localizedError } from '../utils/api';
import { statsTimeseries } from '../api/admin';
import type { Account, Group } from '../types';
import { formatNumber } from '../utils/format';
import AccountGroupFilter from './AccountGroupFilter.vue';
import TimeSeriesBarChart, { type TimeSeriesBucket, type TimeSeriesPeriod } from './TimeSeriesBarChart.vue';

const props = defineProps<{
  accounts: Account[];
  groupsByAccount: Map<string, Group[]>;
}>();

const period = ref<TimeSeriesPeriod>('daily');
const filterAccountId = ref<string>('');
const filterGroupId = ref<string>('');
const buckets = ref<TimeSeriesBucket[]>([]);
const loading = ref<boolean>(false);
const errorMsg = ref<string>('');

const request = createLatestTask<TimeSeriesBucket[]>({
  load: async (signal) => {
    const params: URLSearchParams = new URLSearchParams({ period: period.value });
    if (filterAccountId.value) params.set('accountId', filterAccountId.value);
    if (filterGroupId.value) params.set('groupId', filterGroupId.value);
    return statsTimeseries<TimeSeriesBucket>(params, signal);
  },
  commit: (value) => {
    buckets.value = value;
  },
  error: (err) => {
    buckets.value = [];
    errorMsg.value = localizedError(err, 'admin.ui.statsLoadFailed');
  },
  pending: (value) => {
    loading.value = value;
    if (value) errorMsg.value = '';
  },
});
const load: () => Promise<void> = request.run;
onUnmounted(request.cancel);

watch([period, filterAccountId, filterGroupId], load);
onMounted(load);
</script>

<template>
  <div class="stats-chart">
    <div class="chart-controls admin-form-card">
      <fieldset class="admin-fieldset">
        <legend>{{ $t('admin.ui.keywordPeriodLabel') }}</legend>
        <div class="period-switch admin-segmented">
          <button
            type="button"
            :class="{ active: period === 'daily' }"
            :aria-pressed="period === 'daily'"
            @click="period = 'daily'"
          >
            {{ $t('admin.ui.periodDaily') }}
          </button>
          <button
            type="button"
            :class="{ active: period === 'weekly' }"
            :aria-pressed="period === 'weekly'"
            @click="period = 'weekly'"
          >
            {{ $t('admin.ui.periodWeekly') }}
          </button>
          <button
            type="button"
            :class="{ active: period === 'monthly' }"
            :aria-pressed="period === 'monthly'"
            @click="period = 'monthly'"
          >
            {{ $t('admin.ui.periodMonthly') }}
          </button>
        </div>
      </fieldset>
      <div class="filter-row">
        <AccountGroupFilter
          v-model:account-id="filterAccountId"
          v-model:group-id="filterGroupId"
          :accounts="accounts"
          :groups-by-account="groupsByAccount"
        />
      </div>
    </div>

    <TimeSeriesBarChart
      :buckets="buckets"
      :period="period"
      :loading="loading"
      :error-message="errorMsg"
      :empty-message="$t('admin.ui.noData')"
    >
      <template #footer="{ buckets: displayedBuckets }">
        {{
          $t('admin.ui.totalMessagesPeriod', {
            messages: formatNumber(displayedBuckets.reduce((sum, bucket) => sum + bucket.count, 0)),
            count: displayedBuckets.length,
            unit:
              period === 'daily'
                ? $t('admin.ui.days')
                : period === 'weekly'
                  ? $t('admin.ui.weeks')
                  : $t('admin.ui.months'),
          })
        }}
      </template>
    </TimeSeriesBarChart>
  </div>
</template>

<style scoped>
.stats-chart {
  display: grid;
  gap: 14px;
}

.chart-controls {
  display: grid;
  grid-template-columns: auto minmax(360px, 1fr);
  align-items: end;
  gap: 16px;
}

.period-switch {
  min-width: 260px;
}

.filter-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(160px, 1fr));
  gap: 8px;
}

@media (max-width: 840px) {
  .chart-controls {
    grid-template-columns: 1fr;
  }
  .period-switch {
    min-width: 0;
  }
}

@media (max-width: 560px) {
  .filter-row {
    grid-template-columns: 1fr;
  }
}
</style>
