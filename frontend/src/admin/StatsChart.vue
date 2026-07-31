<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import { useI18n } from 'vue-i18n';
import { fetchJson, localizedError } from '../utils/api';
import type { Account, Group } from '../types';
import { formatNumber } from '../utils/format';

const props = defineProps<{
  accounts: Account[];
  groupsByAccount: Map<string, Group[]>;
}>();

type Period = 'daily' | 'weekly' | 'monthly';
interface Bucket { label: string; count: number }

const period = ref<Period>('daily');
const filterAccountId = ref('');
const filterGroupId = ref('');
const buckets = ref<Bucket[]>([]);
const loading = ref(false);
const errorMsg = ref('');
const { t } = useI18n({ useScope: 'global' });

const filteredGroups = computed(() =>
  filterAccountId.value ? (props.groupsByAccount.get(filterAccountId.value) ?? []) : [],
);

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const params = new URLSearchParams({ period: period.value });
    if (filterAccountId.value) params.set('accountId', filterAccountId.value);
    if (filterGroupId.value) params.set('groupId', filterGroupId.value);
    const data = await fetchJson<{ buckets: Bucket[] }>(`/api/admin/stats/timeseries?${params}`);
    buckets.value = data.buckets ?? [];
  } catch (err) {
    buckets.value = [];
    errorMsg.value = localizedError(err, 'admin.ui.statsLoadFailed');
  } finally {
    loading.value = false;
  }
}

watch([period, filterAccountId, filterGroupId], load);
watch(() => filterAccountId.value, () => { filterGroupId.value = ''; });
onMounted(load);

// --- Chart geometry ---
const W = 800, H = 280;
const MT = 16, MR = 12, MB = 56, ML = 52;
const chartW = computed(() => W - ML - MR);
const chartH = computed(() => H - MT - MB);

const displayed = computed(() => {
  const all = buckets.value;
  const limit = period.value === 'daily' ? 60 : period.value === 'weekly' ? 52 : all.length;
  return all.slice(-limit);
});

const maxCount = computed(() => Math.max(1, ...displayed.value.map((b) => b.count)));

const yTicks = computed(() => {
  const m = maxCount.value;
  const raw = m / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(raw || 1)));
  const step = Math.ceil(raw / mag) * mag || 1;
  const ticks: number[] = [];
  for (let v = 0; v <= m + step; v += step) ticks.push(v);
  return ticks;
});

const barGap = 2;
const barWidth = computed(() => {
  const n = displayed.value.length;
  if (n === 0) return 20;
  return Math.max(2, Math.floor((chartW.value - barGap * (n - 1)) / n));
});

function barX(i: number) {
  const n = displayed.value.length;
  const totalW = n * barWidth.value + (n - 1) * barGap;
  const startX = ML + (chartW.value - totalW) / 2;
  return startX + i * (barWidth.value + barGap);
}

function barH(count: number) {
  return (count / maxCount.value) * chartH.value;
}

function barY(count: number) {
  return MT + chartH.value - barH(count);
}

function yPos(v: number) {
  return MT + chartH.value - (v / maxCount.value) * chartH.value;
}

function formatLabel(label: string) {
  if (period.value === 'daily') return label.slice(5); // MM-DD
  if (period.value === 'weekly') return label.replace(/\d+-W/, 'W');
  return label;
}

const labelStep = computed(() => {
  const n = displayed.value.length;
  if (n <= 20) return 1;
  if (n <= 40) return 2;
  if (n <= 80) return 4;
  return Math.ceil(n / 20);
});

const hovered = ref<number | null>(null);
</script>

<template>
  <div class="stats-chart">
    <div class="chart-controls admin-form-card">
      <fieldset class="admin-fieldset">
        <legend>{{ $t('admin.ui.keywordPeriodLabel') }}</legend>
        <div class="period-switch admin-segmented">
          <button type="button" :class="{ active: period === 'daily' }" :aria-pressed="period === 'daily'" @click="period = 'daily'">{{ $t('admin.ui.periodDaily') }}</button>
          <button type="button" :class="{ active: period === 'weekly' }" :aria-pressed="period === 'weekly'" @click="period = 'weekly'">{{ $t('admin.ui.periodWeekly') }}</button>
          <button type="button" :class="{ active: period === 'monthly' }" :aria-pressed="period === 'monthly'" @click="period = 'monthly'">{{ $t('admin.ui.periodMonthly') }}</button>
        </div>
      </fieldset>
      <div class="filter-row">
        <label class="admin-field">
          <span class="admin-field-label">{{ $t('admin.ui.accountSection') }}</span>
          <select v-model="filterAccountId" class="admin-control">
            <option value="">{{ $t('admin.ui.allAccounts') }}</option>
            <option v-for="a in accounts" :key="a.accountId" :value="a.accountId">
              {{ a.screenName ?? a.label ?? a.accountId }}
            </option>
          </select>
        </label>
        <label class="admin-field">
          <span class="admin-field-label">{{ $t('admin.ui.groupSection') }}</span>
          <select v-model="filterGroupId" class="admin-control" :disabled="!filterAccountId">
            <option value="">{{ $t('admin.ui.allGroups') }}</option>
            <option v-for="g in filteredGroups" :key="g.groupId" :value="g.groupId">
              {{ g.name }}
            </option>
          </select>
        </label>
      </div>
    </div>

    <div class="chart-wrap">
      <div v-if="loading" class="chart-loading">{{ $t('common.loading') }}</div>
      <div v-else-if="errorMsg" class="chart-empty chart-error">{{ errorMsg }}</div>
      <div v-else-if="!displayed.length" class="chart-empty">{{ $t('admin.ui.noData') }}</div>
      <svg v-else :viewBox="`0 0 ${W} ${H}`" class="chart-svg" preserveAspectRatio="xMidYMid meet">
        <!-- Y-axis grid lines + labels -->
        <g v-for="v in yTicks" :key="v">
          <line
            :x1="ML" :y1="yPos(v)"
            :x2="W - MR" :y2="yPos(v)"
            stroke="var(--color-chart-grid)" stroke-width="1"
          />
          <text :x="ML - 6" :y="yPos(v)" text-anchor="end" dominant-baseline="middle"
            font-size="10" fill="var(--color-muted)">{{ formatNumber(v) }}</text>
        </g>

        <!-- Bars -->
        <g v-for="(b, i) in displayed" :key="b.label">
          <rect
            :x="barX(i)" :y="barY(b.count)"
            :width="barWidth" :height="barH(b.count)"
            :fill="hovered === i ? 'var(--color-chart-bar-h)' : 'var(--color-chart-bar)'"
            rx="2"
            style="cursor:pointer; transition: fill 100ms"
            @mouseenter="hovered = i"
            @mouseleave="hovered = null"
          />
          <!-- X-axis label -->
          <text
            v-if="i % labelStep === 0"
            :x="barX(i) + barWidth / 2" :y="MT + chartH + 10"
            text-anchor="end" dominant-baseline="auto"
            font-size="9" fill="var(--color-muted)"
            :transform="`rotate(-40, ${barX(i) + barWidth / 2}, ${MT + chartH + 10})`"
          >{{ formatLabel(b.label) }}</text>
        </g>

        <!-- Axes -->
        <line :x1="ML" :y1="MT" :x2="ML" :y2="MT + chartH" stroke="var(--color-chart-grid)" stroke-width="1" />
        <line :x1="ML" :y1="MT + chartH" :x2="W - MR" :y2="MT + chartH" stroke="var(--color-chart-grid)" stroke-width="1" />

        <!-- Hover tooltip -->
        <g v-if="hovered !== null">
          <rect
            :x="Math.min(barX(hovered) + barWidth / 2 - 30, W - MR - 64)"
            :y="barY(displayed[hovered].count) - 30"
            width="64" height="22" rx="4"
            fill="var(--color-panel)" stroke="var(--color-chart-grid)" stroke-width="1"
          />
          <text
            :x="Math.min(barX(hovered) + barWidth / 2 - 30, W - MR - 64) + 32"
            :y="barY(displayed[hovered].count) - 19 + 5"
            text-anchor="middle" dominant-baseline="middle"
            font-size="11" fill="var(--color-ink)" font-weight="600"
          >{{ formatNumber(displayed[hovered].count) }}</text>
        </g>
      </svg>
    </div>

    <div v-if="displayed.length" class="chart-footer">
      {{ $t('admin.ui.totalMessagesPeriod', { messages: formatNumber(displayed.reduce((s, b) => s + b.count, 0)), count: displayed.length, unit: period === 'daily' ? $t('admin.ui.days') : period === 'weekly' ? $t('admin.ui.weeks') : $t('admin.ui.months') }) }}
    </div>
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

.chart-wrap {
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
  padding: 4px;
  min-height: 180px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.chart-svg { width: 100%; height: auto; display: block; }

.chart-loading,
.chart-empty {
  color: var(--color-muted);
  font-size: 13px;
}
.chart-error { color: var(--color-warn); }

.chart-footer {
  font-size: 12px;
  color: var(--color-muted);
  text-align: right;
}

@media (max-width: 840px) {
  .chart-controls { grid-template-columns: 1fr; }
  .period-switch { min-width: 0; }
}

@media (max-width: 560px) {
  .filter-row { grid-template-columns: 1fr; }
}
</style>
