<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import type { Account, Group } from '../types';
import { createLatestTask } from '../utils/latest-task';
import { localizedError } from '../utils/api';
import { statsUsers } from '../api/admin';
import { formatNumber, formatTime, fallbackAvatar } from '../utils/format';
import { proxiedAvatarUrl } from '../utils/assets';
import { useWebSocket } from '../composables/useWebSocket';
import AccountGroupFilter from './AccountGroupFilter.vue';
import DistributionChart, { type DistributionItem } from './DistributionChart.vue';

const props = defineProps<{ accounts: Account[]; groupsByAccount: Map<string, Group[]> }>();

interface UserStat {
  uid: string | null;
  screenName: string | null;
  avatarUrl?: string | null;
  msgCount: number;
  lastMessageTime: number | null;
}

type UserSortOrder = 'count_desc' | 'count_asc' | 'recent_desc' | 'recent_asc' | 'name_asc';
type UserStatsViewMode = 'table' | 'hbar' | 'pie' | 'treemap';

const SORT_OPTIONS: ReadonlyArray<{ id: UserSortOrder; labelKey: string }> = [
  { id: 'count_desc', labelKey: 'admin.ui.sortCountDesc' },
  { id: 'count_asc', labelKey: 'admin.ui.sortCountAsc' },
  { id: 'recent_desc', labelKey: 'admin.ui.sortRecentDesc' },
  { id: 'recent_asc', labelKey: 'admin.ui.sortRecentAsc' },
  { id: 'name_asc', labelKey: 'admin.ui.sortNameAsc' },
];

const VIEW_MODES: ReadonlyArray<{ id: UserStatsViewMode; labelKey: string }> = [
  { id: 'table', labelKey: 'admin.ui.chartTable' },
  { id: 'hbar', labelKey: 'admin.ui.chartBar' },
  { id: 'pie', labelKey: 'admin.ui.chartPie' },
  { id: 'treemap', labelKey: 'admin.ui.chartTreemap' },
];

const filterAccountId = ref<string>('');
const filterGroupId = ref<string>('');
const sortBy = ref<UserSortOrder>('count_desc');
const viewMode = ref<UserStatsViewMode>('table');
const failedAvatars = ref<Set<string>>(new Set());
const users = ref<UserStat[]>([]);
const hasLoaded = ref<boolean>(false);
const loading = ref<boolean>(false);
const errorMsg = ref<string>('');
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const REALTIME_REFRESH_DEBOUNCE_MS = 250 satisfies number;
const REALTIME_REFRESH_COOLDOWN_MS = 5000 satisfies number;
const IGNORED_REALTIME_SOURCES = new Set<string>([
  'read-position',
  'quote-repair',
  'viewer-attitude',
  'viewer-recall',
]);
let realtimeRefreshTimer: number | undefined;
let lastRealtimeRefreshAt = 0;
const request = createLatestTask<UserStat[]>({
  load: async (signal) => {
    if (!filterAccountId.value) return [];
    const params: URLSearchParams = new URLSearchParams({ accountId: filterAccountId.value });
    if (filterGroupId.value) params.set('groupId', filterGroupId.value);
    if (sortBy.value !== 'count_desc') params.set('sort', sortBy.value);
    return statsUsers<UserStat>(params, signal);
  },
  commit: (value) => {
    users.value = value;
    hasLoaded.value = true;
  },
  error: (err) => {
    if (!hasLoaded.value) {
      users.value = [];
      errorMsg.value = localizedError(err, 'admin.ui.userStatsLoadFailed');
    }
  },
  pending: (value) => {
    loading.value = value;
    if (value && !hasLoaded.value) errorMsg.value = '';
  },
});
const load: () => Promise<void> = request.run;

function cancelRealtimeRefresh(): void {
  if (realtimeRefreshTimer === undefined) return;
  window.clearTimeout(realtimeRefreshTimer);
  realtimeRefreshTimer = undefined;
}

function scheduleRealtimeRefresh(): void {
  if (realtimeRefreshTimer !== undefined || document.hidden) return;
  const elapsed = Date.now() - lastRealtimeRefreshAt;
  const delay = Math.max(REALTIME_REFRESH_DEBOUNCE_MS, REALTIME_REFRESH_COOLDOWN_MS - elapsed);
  realtimeRefreshTimer = window.setTimeout(() => {
    realtimeRefreshTimer = undefined;
    if (document.hidden || !filterAccountId.value) return;
    lastRealtimeRefreshAt = Date.now();
    void request.refresh();
  }, delay);
}

watch(filterAccountId, () => {
  failedAvatars.value = new Set();
});

watch([filterAccountId, filterGroupId, sortBy], () => {
  cancelRealtimeRefresh();
  lastRealtimeRefreshAt = 0;
  hasLoaded.value = false;
  void load();
});

useWebSocket((event) => {
  if (event.type !== 'group-updated' || event.accountId !== filterAccountId.value) return;
  if (filterGroupId.value && event.groupId !== filterGroupId.value) return;
  if ('source' in event && event.source && IGNORED_REALTIME_SOURCES.has(event.source)) return;
  scheduleRealtimeRefresh();
});

onUnmounted(() => {
  cancelRealtimeRefresh();
  request.cancel();
});

function label(name: string | null, uid: string | null): string {
  return name || uid || t('admin.ui.unknown');
}

function avatarKey(u: UserStat): string {
  return u.uid ?? u.screenName ?? '';
}

function avatarSrc(u: UserStat): string {
  const key = avatarKey(u);
  if (!failedAvatars.value.has(key) && u.avatarUrl) {
    const proxied = proxiedAvatarUrl(filterAccountId.value, u.avatarUrl);
    if (proxied) return proxied;
  }
  return fallbackAvatar(u.screenName);
}

function onAvatarError(u: UserStat): void {
  const key = avatarKey(u);
  if (failedAvatars.value.has(key)) return;
  const next = new Set(failedAvatars.value);
  next.add(key);
  failedAvatars.value = next;
}

const sortedUsers = computed<UserStat[]>(() => {
  const rows = users.value.slice();
  rows.sort((a, b) => {
    switch (sortBy.value) {
      case 'count_asc':
        return a.msgCount - b.msgCount || (a.uid ?? '').localeCompare(b.uid ?? '');
      case 'recent_desc':
        return (
          (b.lastMessageTime ?? -1) - (a.lastMessageTime ?? -1) ||
          b.msgCount - a.msgCount ||
          (a.uid ?? '').localeCompare(b.uid ?? '')
        );
      case 'recent_asc':
        return (
          (a.lastMessageTime ?? Number.MAX_SAFE_INTEGER) - (b.lastMessageTime ?? Number.MAX_SAFE_INTEGER) ||
          a.msgCount - b.msgCount ||
          (a.uid ?? '').localeCompare(b.uid ?? '')
        );
      case 'name_asc':
        return (
          label(a.screenName, a.uid).localeCompare(label(b.screenName, b.uid)) ||
          (a.uid ?? '').localeCompare(b.uid ?? '')
        );
      default:
        return b.msgCount - a.msgCount || (a.uid ?? '').localeCompare(b.uid ?? '');
    }
  });
  return rows;
});

const totalMessages = computed<number>(() => users.value.reduce((sum, item) => sum + item.msgCount, 0));

const chartItems = computed<DistributionItem[]>(() =>
  sortedUsers.value.map((u, idx) => ({
    id: u.uid ?? `user-${idx}`,
    label: label(u.screenName, u.uid),
    value: u.msgCount,
  })),
);

function sharePct(count: number): string {
  const total = totalMessages.value;
  if (total <= 0) return '0%';
  const pct = (count / total) * 100;
  return `${pct.toFixed(pct >= 10 ? 1 : 2)}%`;
}
</script>

<template>
  <div class="user-stats">
    <div class="controls admin-form-card">
      <AccountGroupFilter
        v-model:account-id="filterAccountId"
        v-model:group-id="filterGroupId"
        :accounts="accounts"
        :groups-by-account="groupsByAccount"
        account-option-label="selectAccount"
        field-class="admin-field"
        label-class="admin-field-label"
        control-class="filter-select admin-control"
      />
      <label class="admin-field">
        <span class="admin-field-label">{{ $t('admin.ui.sortLabel') }}</span>
        <select v-model="sortBy" class="filter-select admin-control">
          <option v-for="opt in SORT_OPTIONS" :key="opt.id" :value="opt.id">
            {{ $t(opt.labelKey) }}
          </option>
        </select>
      </label>
    </div>

    <div
      v-if="filterAccountId && (hasLoaded || !loading) && !errorMsg && sortedUsers.length"
      class="view-toolbar"
    >
      <div class="admin-segmented view-switcher" role="group" :aria-label="$t('admin.ui.chartTypeLabel')">
        <button
          v-for="mode in VIEW_MODES"
          :key="mode.id"
          type="button"
          :class="{ active: viewMode === mode.id }"
          :aria-pressed="viewMode === mode.id"
          @click="viewMode = mode.id"
        >
          {{ $t(mode.labelKey) }}
        </button>
      </div>
    </div>

    <div v-if="!filterAccountId" class="empty">{{ $t('admin.ui.selectAccountForStats') }}</div>
    <div v-else-if="loading && !hasLoaded" class="empty">{{ $t('common.loading') }}</div>
    <div v-else-if="errorMsg" class="empty error">{{ errorMsg }}</div>
    <div v-else-if="!sortedUsers.length" class="empty">{{ $t('admin.ui.noData') }}</div>
    <DistributionChart
      v-else-if="viewMode !== 'table'"
      :items="chartItems"
      :mode="viewMode"
      :empty-message="$t('admin.ui.noData')"
      :other-label="$t('admin.ui.chartOther')"
      :total-label="$t('admin.ui.chartTotal')"
    />
    <div v-else class="table-wrap">
      <table class="stats-table">
        <thead>
          <tr>
            <th style="width: 40px">#</th>
            <th style="width: 52px"></th>
            <th>{{ $t('admin.ui.user') }}</th>
            <th>UID</th>
            <th class="num">{{ $t('admin.ui.postCount') }}</th>
            <th class="num">{{ $t('admin.ui.share') }}</th>
            <th>{{ $t('admin.ui.lastPost') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(u, i) in sortedUsers" :key="u.uid ?? `null-${i}`">
            <td class="rank">{{ i + 1 }}</td>
            <td>
              <img
                class="row-avatar"
                :src="avatarSrc(u)"
                :alt="u.screenName ?? u.uid ?? ''"
                @error="onAvatarError(u)"
              />
            </td>
            <td>
              <span class="row-name">{{ label(u.screenName, u.uid) }}</span>
            </td>
            <td class="uid-cell">{{ u.uid ?? '—' }}</td>
            <td class="num msg-count">{{ formatNumber(u.msgCount) }}</td>
            <td class="num share-cell">{{ sharePct(u.msgCount) }}</td>
            <td class="time-cell">{{ u.lastMessageTime ? formatTime(u.lastMessageTime) : '—' }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.user-stats {
  display: grid;
  gap: 12px;
}

.controls {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 12px;
}

.view-toolbar {
  display: flex;
  justify-content: flex-end;
}

.view-switcher {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
}

.view-switcher button {
  border: 1px solid var(--color-line);
  border-radius: 7px;
  padding: 5px 10px;
  background: var(--color-panel);
  color: var(--color-ink);
  font-size: 12px;
  cursor: pointer;
}

.view-switcher button.active {
  background: var(--color-ink);
  border-color: var(--color-ink);
  color: var(--color-panel);
}

@media (max-width: 560px) {
  .controls {
    grid-template-columns: 1fr;
  }
}

.empty {
  text-align: center;
  padding: 40px;
  color: var(--color-muted);
  font-size: 13px;
}
.empty.error {
  color: var(--color-warn);
}

.table-wrap {
  overflow-x: auto;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
}

.stats-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

.stats-table th {
  text-align: left;
  padding: 8px 12px;
  color: var(--color-muted);
  font-weight: 600;
  font-size: 12px;
  border-bottom: 1px solid var(--color-line);
  white-space: nowrap;
  background: var(--color-wash);
}

.stats-table td {
  padding: 7px 12px;
  border-bottom: 1px solid var(--color-line);
  vertical-align: middle;
}

.stats-table tr:last-child td {
  border-bottom: none;
}
.stats-table tr:hover {
  background: var(--color-wash);
}

.rank {
  color: var(--color-muted);
  font-weight: 600;
  text-align: center;
}

.row-avatar {
  width: 28px;
  height: 28px;
  min-width: 28px;
  min-height: 28px;
  max-width: none;
  aspect-ratio: 1 / 1;
  flex-shrink: 0;
  border-radius: 50%;
  object-fit: cover;
  display: block;
  background: var(--color-wash);
}

.row-name {
  font-weight: 500;
}

.uid-cell {
  color: var(--color-muted);
  font-family: monospace;
  font-size: 12px;
}

.num {
  text-align: right;
}
.msg-count {
  font-weight: 700;
  color: var(--color-accent);
  font-size: 14px;
}

.share-cell {
  color: var(--color-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.time-cell {
  color: var(--color-muted);
  font-size: 12px;
  white-space: nowrap;
}
</style>
