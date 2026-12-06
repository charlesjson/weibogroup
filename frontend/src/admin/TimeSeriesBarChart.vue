<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { formatNumber } from '../utils/format';
import DistributionChart, { type DistributionItem } from './DistributionChart.vue';

export type TimeSeriesPeriod = 'daily' | 'weekly' | 'monthly';
export type TimeSeriesChartType = 'bar' | 'line' | 'pie' | 'treemap';

export interface TimeSeriesBucket {
  label: string;
  count: number;
}

const props = withDefaults(
  defineProps<{
    buckets: TimeSeriesBucket[];
    period: TimeSeriesPeriod;
    loading?: boolean;
    errorMessage?: string;
    emptyMessage: string;
  }>(),
  {
    loading: false,
    errorMessage: '',
  },
);

const W: number = 800;
const H: number = 280;
const MT: number = 16;
const MR: number = 12;
const MB: number = 56;
const ML: number = 52;
const barGap: number = 2;
const chartW: number = W - ML - MR;
const chartH: number = H - MT - MB;
const chartType = ref<TimeSeriesChartType>('bar');
const hovered: ReturnType<typeof ref<number | null>> = ref<number | null>(null);

const CHART_TYPES: ReadonlyArray<{ id: TimeSeriesChartType; labelKey: string }> = [
  { id: 'bar', labelKey: 'admin.ui.chartBar' },
  { id: 'line', labelKey: 'admin.ui.chartLine' },
  { id: 'pie', labelKey: 'admin.ui.chartPie' },
  { id: 'treemap', labelKey: 'admin.ui.chartTreemap' },
];

const displayed = computed<TimeSeriesBucket[]>(() => {
  const limit: number = props.period === 'daily' ? 60 : props.period === 'weekly' ? 52 : props.buckets.length;
  return props.buckets.slice(-limit);
});

const maxCount = computed<number>(() => Math.max(1, ...displayed.value.map((bucket) => bucket.count)));

const yTicks = computed<number[]>(() => {
  const raw: number = maxCount.value / 4;
  const magnitude: number = Math.pow(10, Math.floor(Math.log10(raw || 1)));
  const step: number = Math.ceil(raw / magnitude) * magnitude || 1;
  const ticks: number[] = [];
  for (let value: number = 0; value <= maxCount.value + step; value += step) ticks.push(value);
  return ticks;
});

const barWidth = computed<number>(() => {
  const count: number = displayed.value.length;
  if (count === 0) return 20;
  return Math.max(2, Math.floor((chartW - barGap * (count - 1)) / count));
});

const labelStep = computed<number>(() => {
  const count: number = displayed.value.length;
  if (count <= 20) return 1;
  if (count <= 40) return 2;
  if (count <= 80) return 4;
  return Math.ceil(count / 20);
});

watch(displayed, (buckets: TimeSeriesBucket[]): void => {
  if (hovered.value !== null && !buckets[hovered.value]) hovered.value = null;
});

function barX(index: number): number {
  const count: number = displayed.value.length;
  const totalWidth: number = count * barWidth.value + (count - 1) * barGap;
  const startX: number = ML + (chartW - totalWidth) / 2;
  return startX + index * (barWidth.value + barGap);
}

function barHeight(count: number): number {
  return (count / maxCount.value) * chartH;
}

function barY(count: number): number {
  return MT + chartH - barHeight(count);
}

function yPosition(value: number): number {
  return MT + chartH - (value / maxCount.value) * chartH;
}

function formatLabel(label: string): string {
  if (props.period === 'daily') return label.slice(5);
  if (props.period === 'weekly') return label.replace(/\d+-W/, 'W');
  return label;
}

function tooltipX(index: number): number {
  return Math.min(barX(index) + barWidth.value / 2 - 30, W - MR - 64);
}

const linePoints = computed<string>(() =>
  displayed.value
    .map((bucket, idx) => `${(barX(idx) + barWidth.value / 2).toFixed(1)},${barY(bucket.count).toFixed(1)}`)
    .join(' '),
);

const areaPath = computed<string>(() => {
  const rows = displayed.value;
  if (!rows.length) return '';
  const firstX = barX(0) + barWidth.value / 2;
  const lastX = barX(rows.length - 1) + barWidth.value / 2;
  const baseY = MT + chartH;
  const coords = rows
    .map((bucket, idx) => `L ${(barX(idx) + barWidth.value / 2).toFixed(1)} ${barY(bucket.count).toFixed(1)}`)
    .join(' ');
  return `M ${firstX.toFixed(1)} ${baseY.toFixed(1)} ${coords} L ${lastX.toFixed(1)} ${baseY.toFixed(1)} Z`;
});

const distributionItems = computed<DistributionItem[]>(() =>
  displayed.value.map((bucket) => ({
    id: bucket.label,
    label: formatLabel(bucket.label),
    value: bucket.count,
  })),
);
</script>

<template>
  <div v-if="displayed.length && !loading && !errorMessage" class="chart-type-row">
    <div class="admin-segmented chart-type-bar" role="group" :aria-label="$t('admin.ui.chartTypeLabel')">
      <button
        v-for="item in CHART_TYPES"
        :key="item.id"
        type="button"
        :class="{ active: chartType === item.id }"
        :aria-pressed="chartType === item.id"
        @click="chartType = item.id"
      >
        {{ $t(item.labelKey) }}
      </button>
    </div>
  </div>

  <DistributionChart
    v-if="!loading && !errorMessage && displayed.length && (chartType === 'pie' || chartType === 'treemap')"
    :items="distributionItems"
    :mode="chartType"
    :empty-message="emptyMessage"
    :other-label="$t('admin.ui.chartOther')"
    :total-label="$t('admin.ui.chartTotal')"
  />

  <div v-else class="chart-wrap">
    <div v-if="loading" class="chart-empty">{{ $t('common.loading') }}</div>
    <div v-else-if="errorMessage" class="chart-empty chart-error">{{ errorMessage }}</div>
    <div v-else-if="!displayed.length" class="chart-empty">{{ emptyMessage }}</div>
    <svg
      v-else-if="chartType === 'bar'"
      :viewBox="`0 0 ${W} ${H}`"
      class="chart-svg"
      preserveAspectRatio="xMidYMid meet"
    >
      <g v-for="value in yTicks" :key="value">
        <line
          :x1="ML"
          :y1="yPosition(value)"
          :x2="W - MR"
          :y2="yPosition(value)"
          stroke="var(--color-chart-grid)"
          stroke-width="1"
        />
        <text
          :x="ML - 6"
          :y="yPosition(value)"
          text-anchor="end"
          dominant-baseline="middle"
          font-size="10"
          fill="var(--color-muted)"
        >
          {{ formatNumber(value) }}
        </text>
      </g>

      <g v-for="(bucket, index) in displayed" :key="bucket.label">
        <rect
          :x="barX(index)"
          :y="barY(bucket.count)"
          :width="barWidth"
          :height="barHeight(bucket.count)"
          :fill="hovered === index ? 'var(--color-chart-bar-h)' : 'var(--color-chart-bar)'"
          rx="2"
          style="cursor: pointer; transition: fill 100ms"
          @mouseenter="hovered = index"
          @mouseleave="hovered = null"
        />
        <text
          v-if="index % labelStep === 0"
          :x="barX(index) + barWidth / 2"
          :y="MT + chartH + 10"
          text-anchor="end"
          dominant-baseline="auto"
          font-size="9"
          fill="var(--color-muted)"
          :transform="`rotate(-40, ${barX(index) + barWidth / 2}, ${MT + chartH + 10})`"
        >
          {{ formatLabel(bucket.label) }}
        </text>
      </g>

      <line :x1="ML" :y1="MT" :x2="ML" :y2="MT + chartH" stroke="var(--color-chart-grid)" stroke-width="1" />
      <line
        :x1="ML"
        :y1="MT + chartH"
        :x2="W - MR"
        :y2="MT + chartH"
        stroke="var(--color-chart-grid)"
        stroke-width="1"
      />

      <g v-if="hovered !== null && displayed[hovered]">
        <rect
          :x="tooltipX(hovered)"
          :y="barY(displayed[hovered].count) - 30"
          width="64"
          height="22"
          rx="4"
          fill="var(--color-panel)"
          stroke="var(--color-chart-grid)"
          stroke-width="1"
        />
        <text
          :x="tooltipX(hovered) + 32"
          :y="barY(displayed[hovered].count) - 14"
          text-anchor="middle"
          dominant-baseline="middle"
          font-size="11"
          fill="var(--color-ink)"
          font-weight="600"
        >
          {{ formatNumber(displayed[hovered].count) }}
        </text>
      </g>
    </svg>

    <svg v-else :viewBox="`0 0 ${W} ${H}`" class="chart-svg line-svg" preserveAspectRatio="xMidYMid meet">
      <g v-for="value in yTicks" :key="value">
        <line
          :x1="ML"
          :y1="yPosition(value)"
          :x2="W - MR"
          :y2="yPosition(value)"
          stroke="var(--color-chart-grid)"
          stroke-width="1"
        />
        <text
          :x="ML - 6"
          :y="yPosition(value)"
          text-anchor="end"
          dominant-baseline="middle"
          font-size="10"
          fill="var(--color-muted)"
        >
          {{ formatNumber(value) }}
        </text>
      </g>

      <path :d="areaPath" fill="var(--color-accent)" fill-opacity="0.14" />
      <polyline
        v-if="displayed.length > 1"
        :points="linePoints"
        fill="none"
        stroke="var(--color-accent)"
        stroke-width="2.2"
        stroke-linejoin="round"
        stroke-linecap="round"
      />

      <g v-for="(bucket, index) in displayed" :key="bucket.label">
        <circle
          :cx="barX(index) + barWidth / 2"
          :cy="barY(bucket.count)"
          :r="hovered === index ? 5 : 3"
          :fill="hovered === index ? 'var(--color-chart-bar-h)' : 'var(--color-accent)'"
        />
        <circle
          :cx="barX(index) + barWidth / 2"
          :cy="barY(bucket.count)"
          r="9"
          fill="transparent"
          style="cursor: pointer"
          @mouseenter="hovered = index"
          @mouseleave="hovered = null"
        />
        <text
          v-if="index % labelStep === 0"
          :x="barX(index) + barWidth / 2"
          :y="MT + chartH + 10"
          text-anchor="end"
          dominant-baseline="auto"
          font-size="9"
          fill="var(--color-muted)"
          :transform="`rotate(-40, ${barX(index) + barWidth / 2}, ${MT + chartH + 10})`"
        >
          {{ formatLabel(bucket.label) }}
        </text>
      </g>

      <line :x1="ML" :y1="MT" :x2="ML" :y2="MT + chartH" stroke="var(--color-chart-grid)" stroke-width="1" />
      <line
        :x1="ML"
        :y1="MT + chartH"
        :x2="W - MR"
        :y2="MT + chartH"
        stroke="var(--color-chart-grid)"
        stroke-width="1"
      />

      <g v-if="hovered !== null && displayed[hovered]">
        <rect
          :x="tooltipX(hovered)"
          :y="Math.max(4, barY(displayed[hovered].count) - 30)"
          width="64"
          height="22"
          rx="4"
          fill="var(--color-panel)"
          stroke="var(--color-chart-grid)"
          stroke-width="1"
        />
        <text
          :x="tooltipX(hovered) + 32"
          :y="Math.max(15, barY(displayed[hovered].count) - 19)"
          text-anchor="middle"
          dominant-baseline="middle"
          font-size="11"
          fill="var(--color-ink)"
          font-weight="600"
        >
          {{ formatNumber(displayed[hovered].count) }}
        </text>
      </g>
    </svg>
  </div>

  <div v-if="displayed.length" class="chart-footer">
    <slot name="footer" :buckets="displayed" />
  </div>
</template>

<style scoped>
.chart-type-row {
  display: flex;
  justify-content: flex-end;
}

.chart-type-bar {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
}

.chart-type-bar button {
  border: 1px solid var(--color-line);
  border-radius: 7px;
  padding: 5px 10px;
  background: var(--color-panel);
  color: var(--color-ink);
  font-size: 12px;
  cursor: pointer;
}

.chart-type-bar button.active {
  background: var(--color-ink);
  border-color: var(--color-ink);
  color: var(--color-panel);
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

.chart-svg {
  width: 100%;
  height: auto;
  display: block;
}

.chart-empty {
  color: var(--color-muted);
  font-size: 13px;
}

.chart-error {
  color: var(--color-warn);
}

.chart-footer {
  font-size: 12px;
  color: var(--color-muted);
  text-align: right;
}
</style>
