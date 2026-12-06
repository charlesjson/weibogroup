<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { formatNumber } from '../utils/format';

export interface DistributionItem {
  id: string;
  label: string;
  value: number;
  subtitle?: string;
}

export type DistributionChartMode = 'pie' | 'treemap' | 'hbar';

interface PreparedItem extends DistributionItem {
  color: string;
  share: number;
  isOther?: boolean;
}

interface PieSlice extends PreparedItem {
  path: string;
  isFullRing: boolean;
}

interface TreemapTile extends PreparedItem {
  x: number;
  y: number;
  w: number;
  h: number;
}

const PALETTE: readonly string[] = [
  '#b53f37',
  '#2f6f9f',
  '#2e8b6e',
  '#d48823',
  '#7b5ea7',
  '#3a8fb7',
  '#c75d7b',
  '#5d7a3c',
];
const OTHER_COLOR = '#8c857b';

const props = withDefaults(
  defineProps<{
    items: DistributionItem[];
    mode: DistributionChartMode;
    emptyMessage: string;
    otherLabel?: string;
    totalLabel?: string;
  }>(),
  {
    otherLabel: 'Other',
    totalLabel: 'Total',
  },
);

const hoveredId = ref<string | null>(null);

const positiveSorted = computed<DistributionItem[]>(() =>
  props.items
    .filter((item) => Number.isFinite(item.value) && item.value > 0)
    .slice()
    .sort((a, b) => b.value - a.value),
);

const grandTotal = computed<number>(() => positiveSorted.value.reduce((sum, item) => sum + item.value, 0));

function buildSlices(limit: number): PreparedItem[] {
  const source = positiveSorted.value;
  const total = grandTotal.value;
  if (!source.length || total <= 0) return [];
  const head = source.slice(0, limit).map((item, idx) => ({
    ...item,
    color: PALETTE[idx % PALETTE.length],
    share: item.value / total,
  }));
  if (source.length > limit) {
    const restValue = source.slice(limit).reduce((sum, item) => sum + item.value, 0);
    if (restValue > 0) {
      head.push({
        id: '__other__',
        label: props.otherLabel,
        value: restValue,
        color: OTHER_COLOR,
        share: restValue / total,
        isOther: true,
      });
    }
  }
  return head;
}

const pieItems = computed<PreparedItem[]>(() => buildSlices(8));
const treemapItems = computed<PreparedItem[]>(() => buildSlices(16));
const hbarItems = computed<PreparedItem[]>(() => {
  const total = grandTotal.value || 1;
  return positiveSorted.value.slice(0, 15).map((item, idx) => ({
    ...item,
    color: PALETTE[idx % PALETTE.length],
    share: item.value / total,
  }));
});

const hbarMax = computed<number>(() => Math.max(1, ...hbarItems.value.map((item) => item.value)));

watch(
  () => [props.mode, positiveSorted.value],
  () => {
    hoveredId.value = null;
  },
);

const pieSlices = computed<PieSlice[]>(() => {
  const items = pieItems.value;
  if (!items.length) return [];
  if (items.length === 1) {
    return [{ ...items[0], path: '', isFullRing: true }];
  }
  const cx = 130;
  const cy = 130;
  const rOuter = 106;
  const rInner = 58;
  let angle = -Math.PI / 2;
  return items.map((item) => {
    const sweep = item.share * Math.PI * 2;
    const start = angle;
    const end = angle + sweep;
    angle = end;
    const largeArc = sweep > Math.PI ? 1 : 0;
    const x1 = cx + rOuter * Math.cos(start);
    const y1 = cy + rOuter * Math.sin(start);
    const x2 = cx + rOuter * Math.cos(end);
    const y2 = cy + rOuter * Math.sin(end);
    const x3 = cx + rInner * Math.cos(end);
    const y3 = cy + rInner * Math.sin(end);
    const x4 = cx + rInner * Math.cos(start);
    const y4 = cy + rInner * Math.sin(start);
    const path = [
      `M ${x1.toFixed(2)} ${y1.toFixed(2)}`,
      `A ${rOuter} ${rOuter} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`,
      `L ${x3.toFixed(2)} ${y3.toFixed(2)}`,
      `A ${rInner} ${rInner} 0 ${largeArc} 0 ${x4.toFixed(2)} ${y4.toFixed(2)}`,
      'Z',
    ].join(' ');
    return { ...item, path, isFullRing: false };
  });
});

const TREEMAP_W = 800;
const TREEMAP_H = 300;

const treemapTiles = computed<TreemapTile[]>(() => {
  const items = treemapItems.value;
  const total = items.reduce((sum, item) => sum + item.value, 0);
  if (!items.length || total <= 0) return [];

  const totalArea = TREEMAP_W * TREEMAP_H;
  const weighted = items.map((item) => ({ item, area: (item.value / total) * totalArea }));
  const tiles: TreemapTile[] = [];

  function worstAspect(areas: number[], shortEdge: number): number {
    if (!areas.length || shortEdge <= 0) return Infinity;
    let sum = 0;
    let maxA = 0;
    let minA = Infinity;
    for (const a of areas) {
      sum += a;
      if (a > maxA) maxA = a;
      if (a < minA) minA = a;
    }
    if (sum <= 0 || minA <= 0) return Infinity;
    const s2 = shortEdge * shortEdge;
    return Math.max((s2 * maxA) / (sum * sum), (sum * sum) / (s2 * minA));
  }

  function layoutRow(
    row: typeof weighted,
    x: number,
    y: number,
    w: number,
    h: number,
  ): { x: number; y: number; w: number; h: number } {
    const sum = row.reduce((acc, r) => acc + r.area, 0);
    if (w >= h) {
      const rowW = h > 0 ? sum / h : 0;
      let cy = y;
      for (const entry of row) {
        const th = rowW > 0 ? entry.area / rowW : 0;
        tiles.push({ ...entry.item, x, y: cy, w: rowW, h: th });
        cy += th;
      }
      return { x: x + rowW, y, w: Math.max(0, w - rowW), h };
    }
    const rowH = w > 0 ? sum / w : 0;
    let cx = x;
    for (const entry of row) {
      const tw = rowH > 0 ? entry.area / rowH : 0;
      tiles.push({ ...entry.item, x: cx, y, w: tw, h: rowH });
      cx += tw;
    }
    return { x, y: y + rowH, w, h: Math.max(0, h - rowH) };
  }

  let rect = { x: 0, y: 0, w: TREEMAP_W, h: TREEMAP_H };
  let remaining = weighted.slice();
  let row: typeof weighted = [];

  while (remaining.length > 0) {
    const next = remaining[0];
    const shortEdge = Math.min(rect.w, rect.h);
    if (
      row.length === 0 ||
      worstAspect([...row.map((r) => r.area), next.area], shortEdge) <=
        worstAspect(
          row.map((r) => r.area),
          shortEdge,
        )
    ) {
      row.push(next);
      remaining.shift();
    } else {
      rect = layoutRow(row, rect.x, rect.y, rect.w, rect.h);
      row = [];
    }
  }
  if (row.length > 0) {
    layoutRow(row, rect.x, rect.y, rect.w, rect.h);
  }
  return tiles;
});

const activePieItem = computed<PreparedItem | null>(
  () => pieItems.value.find((item) => item.id === hoveredId.value) ?? null,
);

const activeTreemapItem = computed<PreparedItem | null>(
  () => treemapItems.value.find((item) => item.id === hoveredId.value) ?? null,
);

function pct(share: number): string {
  return `${(share * 100).toFixed(share * 100 >= 10 ? 1 : 2)}%`;
}

function truncateTileText(text: string, maxChars: number): string {
  if (maxChars <= 1) return '';
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}
</script>

<template>
  <div class="dist-chart-wrap">
    <div v-if="!positiveSorted.length" class="dist-empty">{{ emptyMessage }}</div>

    <div v-else-if="mode === 'pie'" class="pie-layout">
      <svg class="dist-svg pie-svg" viewBox="0 0 260 260" role="img" :aria-label="totalLabel">
        <g v-for="slice in pieSlices" :key="slice.id">
          <circle
            v-if="slice.isFullRing"
            cx="130"
            cy="130"
            r="82"
            fill="none"
            :stroke="slice.color"
            stroke-width="48"
            class="pie-slice"
            @mouseenter="hoveredId = slice.id"
            @mouseleave="hoveredId = null"
          >
            <title>{{ slice.label }}: {{ formatNumber(slice.value) }} ({{ pct(slice.share) }})</title>
          </circle>
          <path
            v-else
            :d="slice.path"
            :fill="slice.color"
            stroke="var(--color-panel)"
            stroke-width="2"
            class="pie-slice"
            :class="{ dimmed: hoveredId !== null && hoveredId !== slice.id }"
            @mouseenter="hoveredId = slice.id"
            @mouseleave="hoveredId = null"
          >
            <title>{{ slice.label }}: {{ formatNumber(slice.value) }} ({{ pct(slice.share) }})</title>
          </path>
        </g>
        <text x="130" y="122" text-anchor="middle" font-size="11" fill="var(--color-muted)" font-weight="600">
          {{ activePieItem ? truncateTileText(activePieItem.label, 12) : totalLabel }}
        </text>
        <text x="130" y="142" text-anchor="middle" font-size="17" fill="var(--color-ink)" font-weight="700">
          {{ formatNumber(activePieItem ? activePieItem.value : grandTotal) }}
        </text>
        <text
          v-if="activePieItem"
          x="130"
          y="158"
          text-anchor="middle"
          font-size="11"
          fill="var(--color-accent)"
          font-weight="600"
        >
          {{ pct(activePieItem.share) }}
        </text>
      </svg>

      <ul class="pie-legend">
        <li
          v-for="item in pieItems"
          :key="item.id"
          class="legend-row"
          :class="{ active: hoveredId === item.id }"
          @mouseenter="hoveredId = item.id"
          @mouseleave="hoveredId = null"
        >
          <span class="legend-swatch" :style="{ background: item.color }"></span>
          <span class="legend-name" :title="item.label">{{ item.label }}</span>
          <span class="legend-val">{{ formatNumber(item.value) }}</span>
          <span class="legend-pct">{{ pct(item.share) }}</span>
        </li>
      </ul>
    </div>

    <div v-else-if="mode === 'treemap'" class="treemap-layout">
      <svg
        class="dist-svg treemap-svg"
        :viewBox="`0 0 ${TREEMAP_W} ${TREEMAP_H}`"
        preserveAspectRatio="xMidYMid meet"
        role="img"
      >
        <g
          v-for="tile in treemapTiles"
          :key="tile.id"
          class="treemap-tile"
          :class="{ dimmed: hoveredId !== null && hoveredId !== tile.id }"
          @mouseenter="hoveredId = tile.id"
          @mouseleave="hoveredId = null"
        >
          <rect
            :x="tile.x + 2"
            :y="tile.y + 2"
            :width="Math.max(0, tile.w - 4)"
            :height="Math.max(0, tile.h - 4)"
            rx="6"
            :fill="tile.color"
          >
            <title>{{ tile.label }}: {{ formatNumber(tile.value) }} ({{ pct(tile.share) }})</title>
          </rect>
          <text
            v-if="tile.w >= 56 && tile.h >= 34"
            :x="tile.x + 10"
            :y="tile.y + 21"
            fill="#ffffff"
            font-size="12"
            font-weight="700"
            pointer-events="none"
          >
            {{ truncateTileText(tile.label, Math.max(3, Math.floor((tile.w - 20) / 10))) }}
          </text>
          <text
            v-if="tile.w >= 64 && tile.h >= 52"
            :x="tile.x + 10"
            :y="tile.y + 39"
            fill="rgba(255,255,255,0.9)"
            font-size="11"
            font-weight="500"
            pointer-events="none"
          >
            {{ formatNumber(tile.value) }} · {{ pct(tile.share) }}
          </text>
        </g>
      </svg>
      <div class="treemap-caption">
        <template v-if="activeTreemapItem">
          <span class="legend-swatch" :style="{ background: activeTreemapItem.color }"></span>
          <strong>{{ activeTreemapItem.label }}</strong>
          <span>{{ formatNumber(activeTreemapItem.value) }}</span>
          <span class="legend-pct">({{ pct(activeTreemapItem.share) }})</span>
        </template>
        <template v-else>
          <span>{{ totalLabel }}: {{ formatNumber(grandTotal) }}</span>
        </template>
      </div>
    </div>

    <div v-else class="hbar-list">
      <div v-for="(item, idx) in hbarItems" :key="item.id" class="hbar-row">
        <span class="hbar-rank">{{ idx + 1 }}</span>
        <span class="hbar-label" :title="item.label">{{ item.label }}</span>
        <div class="hbar-track">
          <div
            class="hbar-fill"
            :style="{ width: `${Math.max(2, (item.value / hbarMax) * 100)}%`, background: item.color }"
          ></div>
        </div>
        <span class="hbar-val">{{ formatNumber(item.value) }}</span>
        <span class="hbar-pct">{{ pct(item.share) }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.dist-chart-wrap {
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
  padding: 14px;
  min-height: 180px;
  max-width: 100%;
  overflow: hidden;
  display: grid;
  align-items: center;
}

.dist-empty {
  text-align: center;
  color: var(--color-muted);
  font-size: 13px;
  padding: 24px 0;
}

.dist-svg {
  display: block;
  max-width: 100%;
  height: auto;
}

.pie-layout {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 20px;
  width: 100%;
  min-width: 0;
}

.pie-svg {
  width: 240px;
  flex-shrink: 0;
}

.pie-slice,
.treemap-tile {
  cursor: pointer;
  transition: opacity 140ms ease;
}

.pie-slice.dimmed,
.treemap-tile.dimmed {
  opacity: 0.45;
}

.pie-legend {
  list-style: none;
  margin: 0;
  padding: 0;
  flex: 1 1 220px;
  min-width: 0;
  max-width: 100%;
  display: grid;
  gap: 5px;
}

.legend-row {
  display: grid;
  grid-template-columns: 10px minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 7px;
  font-size: 12.5px;
  cursor: pointer;
  transition: background 120ms ease;
}

.legend-row:hover,
.legend-row.active {
  background: var(--color-wash);
}

.legend-swatch {
  width: 10px;
  height: 10px;
  border-radius: 3px;
  display: inline-block;
  flex-shrink: 0;
}

.legend-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}

.legend-val {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.legend-pct {
  color: var(--color-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  min-width: 44px;
  text-align: right;
}

.treemap-layout {
  display: grid;
  gap: 8px;
  min-width: 0;
}

.treemap-svg {
  width: 100%;
}

.treemap-caption {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  min-height: 20px;
  font-size: 12px;
  color: var(--color-muted);
}

.treemap-caption strong {
  color: var(--color-ink);
}

.hbar-list {
  display: grid;
  gap: 8px;
  width: 100%;
  min-width: 0;
}

.hbar-row {
  display: grid;
  grid-template-columns: 24px minmax(80px, 140px) minmax(80px, 1fr) auto auto;
  align-items: center;
  gap: 10px;
  font-size: 12.5px;
}

.hbar-rank {
  color: var(--color-muted);
  font-weight: 600;
  text-align: center;
}

.hbar-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}

.hbar-track {
  height: 12px;
  border-radius: 999px;
  background: var(--color-wash);
  overflow: hidden;
  min-width: 0;
}

.hbar-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 180ms ease;
}

.hbar-val {
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.hbar-pct {
  color: var(--color-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  min-width: 44px;
  text-align: right;
}
</style>
