<script setup lang="ts">
import { ref, computed, watch, onUnmounted } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import { createLatestTask } from '../utils/latest-task';
import { localizedError } from '../utils/api';
import { statsKeyword } from '../api/admin';
import type { Account, Group } from '../types';
import { formatNumber } from '../utils/format';
import AccountGroupFilter from './AccountGroupFilter.vue';
import TimeSeriesBarChart, { type TimeSeriesBucket, type TimeSeriesPeriod } from './TimeSeriesBarChart.vue';

const props = defineProps<{
  accounts: Account[];
  groupsByAccount: Map<string, Group[]>;
}>();

const keyword = ref<string>('');
const period = ref<TimeSeriesPeriod>('daily');
const filterAccountId = ref<string>('');
const filterGroupId = ref<string>('');
const buckets = ref<TimeSeriesBucket[]>([]);
const loading = ref<boolean>(false);
const errorMsg = ref<string>('');
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

const request = createLatestTask<TimeSeriesBucket[]>({
  load: async (signal) => {
    if (!keyword.value.trim()) return [];
    const params: URLSearchParams = new URLSearchParams({
      keyword: keyword.value.trim(),
      period: period.value,
    });
    if (filterAccountId.value) params.set('accountId', filterAccountId.value);
    if (filterGroupId.value) params.set('groupId', filterGroupId.value);
    return statsKeyword<TimeSeriesBucket>(params, signal);
  },
  commit: (value) => {
    buckets.value = value;
  },
  error: (err) => {
    buckets.value = [];
    errorMsg.value = localizedError(err, 'admin.ui.keywordStatsLoadFailed');
  },
  pending: (value) => {
    loading.value = value;
    if (value) errorMsg.value = '';
  },
});
const load: () => Promise<void> = request.run;
onUnmounted(request.cancel);

function onKeywordInput() {
  request.cancel();
  buckets.value = [];
  if (debounceTimer !== null) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(load, 400);
}

watch([period, filterAccountId, filterGroupId], () => {
  if (keyword.value.trim()) load();
});

onUnmounted(() => {
  if (debounceTimer !== null) clearTimeout(debounceTimer);
});

const chartEmptyMessage = computed<string>(() =>
  keyword.value.trim()
    ? t('admin.ui.keywordNoMatches', { keyword: keyword.value })
    : t('admin.ui.searchKeywordEmpty'),
);
</script>

<template>
  <div class="kw-stats">
    <div class="kw-controls admin-form-card">
      <label class="kw-field kw-search-field">
        <span class="kw-field-label">{{ $t('admin.ui.keywordSearchLabel') }}</span>
        <input
          v-model="keyword"
          class="kw-input admin-control"
          type="text"
          :placeholder="$t('admin.ui.searchKeyword')"
          @input="onKeywordInput"
        />
      </label>
      <fieldset class="kw-field kw-period-field">
        <legend class="kw-field-label">{{ $t('admin.ui.keywordPeriodLabel') }}</legend>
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
      <AccountGroupFilter
        v-model:account-id="filterAccountId"
        v-model:group-id="filterGroupId"
        :accounts="accounts"
        :groups-by-account="groupsByAccount"
        field-class="kw-field"
        label-class="kw-field-label"
        control-class="kw-select admin-control"
      />
    </div>

    <TimeSeriesBarChart
      :buckets="buckets"
      :period="period"
      :loading="loading"
      :error-message="errorMsg"
      :empty-message="chartEmptyMessage"
    >
      <template #footer="{ buckets: displayedBuckets }">
        {{
          $t('admin.ui.keywordPeriodTotal', {
            keyword,
            count: formatNumber(displayedBuckets.reduce((sum, bucket) => sum + bucket.count, 0)),
            periods: displayedBuckets.length,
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
.kw-stats {
  display: grid;
  gap: 14px;
}

.kw-controls {
  display: grid;
  grid-template-columns: minmax(240px, 1.4fr) minmax(220px, auto) repeat(2, minmax(180px, 1fr));
  gap: 12px;
  align-items: end;
  padding: 14px;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  background: var(--color-surface);
}

.kw-field {
  display: grid;
  gap: 6px;
  min-width: 0;
  border: 0;
  margin: 0;
  padding: 0;
}

.kw-search-field {
  min-width: 0;
}

.kw-field-label {
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  line-height: 1;
}

.kw-input,
.kw-select {
  width: 100%;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  padding: 8px 11px;
  font-size: 13px;
  background: var(--color-panel);
  color: var(--color-ink);
  min-height: 38px;
  transition:
    border-color 120ms ease,
    box-shadow 120ms ease,
    background-color 120ms ease;
}

.kw-input:hover,
.kw-select:hover:not(:disabled) {
  border-color: var(--color-muted);
}

.kw-input:focus,
.kw-select:focus {
  outline: none;
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px var(--color-accent-soft);
  background: var(--color-panel);
}

.kw-select:disabled {
  opacity: 0.58;
  cursor: not-allowed;
  background: var(--color-wash);
}

.period-switch {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  border: 1px solid var(--color-line);
  border-radius: 8px;
  overflow: hidden;
  min-height: 38px;
  background: var(--color-panel);
}

.period-switch button {
  border: none;
  background: transparent;
  color: var(--color-muted);
  padding: 8px 14px;
  font-size: 13px;
  font-weight: 600;
  border-right: 1px solid var(--color-line);
  transition:
    background 120ms,
    color 120ms;
  white-space: nowrap;
}

.period-switch button:last-child {
  border-right: none;
}
.period-switch button:hover:not(.active) {
  background: var(--color-wash);
  color: var(--color-ink);
}
.period-switch button.active {
  background: var(--color-ink);
  color: var(--color-panel);
  font-weight: 700;
}

@media (max-width: 1180px) {
  .kw-controls {
    grid-template-columns: minmax(240px, 1fr) minmax(220px, 1fr);
  }
}

@media (max-width: 720px) {
  .kw-controls {
    grid-template-columns: 1fr;
    padding: 12px;
  }
}
</style>
