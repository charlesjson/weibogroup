<script setup lang="ts">
import { ref, computed, watch, onUnmounted } from 'vue';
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

const keyword = ref('');
const period = ref<Period>('daily');
const filterAccountId = ref('');
const filterGroupId = ref('');
const buckets = ref<Bucket[]>([]);
const loading = ref(false);
const searched = ref(false);
const errorMsg = ref('');
const { t } = useI18n({ useScope: 'global' });
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

const filteredGroups = computed(() =>
  filterAccountId.value ? (props.groupsByAccount.get(filterAccountId.value) ?? []) : [],
);

watch(() => filterAccountId.value, () => { filterGroupId.value = ''; });

async function load() {
  if (!keyword.value.trim()) { buckets.value = []; searched.value = false; return; }
  loading.value = true;
  searched.value = true;
  errorMsg.value = '';
  try {
    const params = new URLSearchParams({ keyword: keyword.value.trim(), period: period.value });
    if (filterAccountId.value) params.set('accountId', filterAccountId.value);
    if (filterGroupId.value) params.set('groupId', filterGroupId.value);
    const data = await fetchJson<{ buckets: Bucket[] }>(`/api/admin/stats/keyword?${params}`);
    buckets.value = data.buckets ?? [];
  } catch (err) {
    buckets.value = [];
    errorMsg.value = localizedError(err, 'admin.ui.keywordStatsLoadFailed');
  } finally {
    loading.value = false;
  }
}

function onKeywordInput() {
  if (debounceTimer !== null) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(load, 400);
}

watch([period, filterAccountId, filterGroupId], () => {
  if (keyword.value.trim()) load();
});

onUnmounted(() => {
  if (debounceTimer !== null) clearTimeout(debounceTimer);
});

// --- Chart geometry (same as StatsChart) ---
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

function barH(count: number) { return (count / maxCount.value) * chartH.value; }
function barY(count: number) { return MT + chartH.value - barH(count); }
function yPos(v: number) { return MT + chartH.value - (v / maxCount.value) * chartH.value; }

function formatLabel(label: string) {
  if (period.value === 'daily') return label.slice(5);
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
          <button type="button" :class="{ active: period === 'daily' }" :aria-pressed="period === 'daily'" @click="period = 'daily'">{{ $t('admin.ui.periodDaily') }}</button>
          <button type="button" :class="{ active: period === 'weekly' }" :aria-pressed="period === 'weekly'" @click="period = 'weekly'">{{ $t('admin.ui.periodWeekly') }}</button>
          <button type="button" :class="{ active: period === 'monthly' }" :aria-pressed="period === 'monthly'" @click="period = 'monthly'">{{ $t('admin.ui.periodMonthly') }}</button>
        </div>
      </fieldset>
      <label class="kw-field">
        <span class="kw-field-label">{{ $t('admin.ui.accountSection') }}</span>
        <select v-model="filterAccountId" class="kw-select admin-control">
          <option value="">{{ $t('admin.ui.allAccounts') }}</option>
          <option v-for="a in accounts" :key="a.accountId" :value="a.accountId">
            {{ a.screenName ?? a.label ?? a.accountId }}
          </option>
        </select>
      </label>
      <label class="kw-field">
        <span class="kw-field-label">{{ $t('admin.ui.groupSection') }}</span>
        <select v-model="filterGroupId" class="kw-select admin-control" :disabled="!filterAccountId">
          <option value="">{{ $t('admin.ui.allGroups') }}</option>
          <option v-for="g in filteredGroups" :key="g.groupId" :value="g.groupId">
            {{ g.name }}
          </option>
        </select>
      </label>
    </div>

    <div class="chart-wrap">
      <div v-if="!keyword.trim()" class="chart-empty">{{ $t('admin.ui.searchKeywordEmpty') }}</div>
      <div v-else-if="loading" class="chart-empty">{{ $t('admin.ui.searching') }}</div>
      <div v-else-if="errorMsg" class="chart-empty chart-error">{{ errorMsg }}</div>
      <div v-else-if="searched && !displayed.length" class="chart-empty">{{ $t('admin.ui.keywordNoMatches', { keyword }) }}</div>
      <svg v-else-if="displayed.length" :viewBox="`0 0 ${W} ${H}`" class="chart-svg" preserveAspectRatio="xMidYMid meet">
        <g v-for="v in yTicks" :key="v">
          <line :x1="ML" :y1="yPos(v)" :x2="W - MR" :y2="yPos(v)" stroke="var(--color-chart-grid)" stroke-width="1" />
          <text :x="ML - 6" :y="yPos(v)" text-anchor="end" dominant-baseline="middle" font-size="10" fill="var(--color-muted)">
            {{ formatNumber(v) }}
          </text>
        </g>
        <g v-for="(b, i) in displayed" :key="b.label">
          <rect
            :x="barX(i)" :y="barY(b.count)" :width="barWidth" :height="barH(b.count)"
            :fill="hovered === i ? 'var(--color-chart-bar-h)' : 'var(--color-chart-bar)'"
            rx="2" style="cursor:pointer; transition: fill 100ms"
            @mouseenter="hovered = i" @mouseleave="hovered = null"
          />
          <text
            v-if="i % labelStep === 0"
            :x="barX(i) + barWidth / 2" :y="MT + chartH + 10"
            text-anchor="end" dominant-baseline="auto" font-size="9" fill="var(--color-muted)"
            :transform="`rotate(-40, ${barX(i) + barWidth / 2}, ${MT + chartH + 10})`"
          >{{ formatLabel(b.label) }}</text>
        </g>
        <line :x1="ML" :y1="MT" :x2="ML" :y2="MT + chartH" stroke="var(--color-chart-grid)" stroke-width="1" />
        <line :x1="ML" :y1="MT + chartH" :x2="W - MR" :y2="MT + chartH" stroke="var(--color-chart-grid)" stroke-width="1" />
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
      {{ $t('admin.ui.keywordPeriodTotal', { keyword, count: formatNumber(displayed.reduce((s, b) => s + b.count, 0)), periods: displayed.length, unit: period === 'daily' ? $t('admin.ui.days') : period === 'weekly' ? $t('admin.ui.weeks') : $t('admin.ui.months') }) }}
    </div>
  </div>
</template>

<style scoped>
.kw-stats { display: grid; gap: 14px; }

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

.kw-search-field { min-width: 0; }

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
  transition: border-color 120ms ease, box-shadow 120ms ease, background-color 120ms ease;
}

.kw-input:hover,
.kw-select:hover:not(:disabled) { border-color: var(--color-muted); }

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
  border: none; background: transparent; color: var(--color-muted);
  padding: 8px 14px; font-size: 13px; font-weight: 600;
  border-right: 1px solid var(--color-line);
  transition: background 120ms, color 120ms;
  white-space: nowrap;
}

.period-switch button:last-child { border-right: none; }
.period-switch button:hover:not(.active) { background: var(--color-wash); color: var(--color-ink); }
.period-switch button.active {
  background: var(--color-ink);
  color: var(--color-panel);
  font-weight: 700;
}

.chart-wrap {
  border: 1px solid var(--color-line);
  border-radius: 10px; background: var(--color-panel); padding: 4px;
  min-height: 180px; display: flex; align-items: center; justify-content: center;
}

.chart-svg { width: 100%; height: auto; display: block; }
.chart-empty { color: var(--color-muted); font-size: 13px; }
.chart-error { color: var(--color-warn); }
.chart-footer { font-size: 12px; color: var(--color-muted); text-align: right; }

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
