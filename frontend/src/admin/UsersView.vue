<script setup lang="ts">
import { ref, inject, computed, defineAsyncComponent, watch, onMounted, onUnmounted, type Ref } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import type { Account, Group, UserProfile } from '../types';
import { listAccountGroups, listGroupMembers, listUserProfiles } from '../api/accounts';
import { formatTime, fallbackAvatar } from '../utils/format';
import { proxiedAvatarUrl } from '../utils/assets';
import { groupDirectoryKey } from '../composables/group-directory';
import { createLatestTask } from '../utils/latest-task';
import { localizedError } from '../utils/api';

const UserProfileModal: typeof import('./UserProfileModal.vue').default = defineAsyncComponent(
  () => import('./UserProfileModal.vue'),
);

const props = defineProps<{ accounts: Account[] }>();

const selectedAccountId = ref<string>('');
const selectedGroupId = ref<string>('');
const searchQuery = ref<string>('');
const groups = ref<Group[]>([]);
const users = ref<UserProfile[]>([]);
const total = ref<number>(0);
const offset = ref<number>(0);
const PAGE = 100 satisfies number;
const loading = ref<boolean>(false);
const errorMsg = ref<string>('');
const selectedProfile = ref<UserProfile | null>(null);
const { t, locale }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const directory: { groups: Ref<Map<string, Group[]>>; ensure(accountId: string): Promise<void> } | undefined =
  inject(groupDirectoryKey, undefined);
const groupRequest: { run: () => Promise<void>; refresh: () => Promise<void>; cancel: () => void } =
  createLatestTask({
    load: async (signal) => {
      const id: string = selectedAccountId.value;
      if (!id) return [];
      if (!directory) return listAccountGroups(id, signal);
      await directory.ensure(id);
      return directory.groups.value.get(id) ?? [];
    },
    commit: (value) => {
      groups.value = value.filter((g) => Number(g.tracked));
    },
    error: (error) => {
      errorMsg.value = localizedError(error);
    },
  });
const userRequest: { run: () => Promise<void>; refresh: () => Promise<void>; cancel: () => void } =
  createLatestTask({
    load: async (signal) => {
      const params: URLSearchParams = new URLSearchParams({
        limit: String(PAGE),
        offset: String(offset.value),
      });
      if (selectedAccountId.value) params.set('accountId', selectedAccountId.value);
      if (selectedGroupId.value) params.set('groupId', selectedGroupId.value);
      return selectedGroupId.value
        ? listGroupMembers(selectedAccountId.value, selectedGroupId.value, params, signal)
        : listUserProfiles(params, signal);
    },
    commit: (data) => {
      users.value = 'members' in data ? data.members : data.users;
      total.value = data.total;
    },
    error: (err) => {
      users.value = [];
      total.value = 0;
      errorMsg.value = localizedError(err, 'admin.ui.usersLoadFailed');
    },
    pending: (value) => {
      loading.value = value;
      if (value) errorMsg.value = '';
    },
  });
const loadUsers: () => Promise<void> = userRequest.run;
watch(selectedAccountId, () => {
  selectedGroupId.value = '';
  searchQuery.value = '';
  groups.value = [];
  offset.value = 0;
  void groupRequest.run();
});
watch([selectedAccountId, selectedGroupId], () => {
  offset.value = 0;
  void loadUsers();
});
onUnmounted(() => {
  groupRequest.cancel();
  userRequest.cancel();
});

onMounted(loadUsers);

function prevPage(): void {
  if (offset.value > 0) {
    offset.value -= PAGE;
    loadUsers();
  }
}
function nextPage(): void {
  if (offset.value + PAGE < total.value) {
    offset.value += PAGE;
    loadUsers();
  }
}

const filtered = computed<UserProfile[]>(() => {
  const q: string = searchQuery.value.trim().toLowerCase();
  if (!q) return users.value;
  return users.value.filter(
    (u) =>
      (u.screenName ?? '').toLowerCase().includes(q) || u.uid.includes(q) || (u.location ?? '').includes(q),
  );
});

function genderLabel(g: string | undefined): string {
  if (g === 'm') return t('admin.ui.male');
  if (g === 'f') return t('admin.ui.female');
  return '-';
}

const numberFormatters = new Map<string, Intl.NumberFormat>();

function getUserNumberFormatter(loc: string, compact: boolean): Intl.NumberFormat {
  const key: string = `${loc}:${compact ? 'compact' : 'standard'}`;
  let formatter: Intl.NumberFormat | undefined = numberFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(loc, {
      notation: compact ? 'compact' : 'standard',
      maximumFractionDigits: 1,
    });
    numberFormatters.set(key, formatter);
  }
  return formatter;
}

function fmt(n: number | undefined): string {
  if (n == null) return '-';
  return getUserNumberFormatter(locale.value, n >= 10000).format(n);
}

type ColumnKey =
  | 'avatar'
  | 'nickname'
  | 'uid'
  | 'gender'
  | 'location'
  | 'following'
  | 'followers'
  | 'level'
  | 'verified'
  | 'collectedAt';

interface ColumnSpec {
  key: ColumnKey;
  labelKey?: string;
  literalLabel?: string;
  defaultWidth: number;
  min: number;
  max: number;
}

const COLUMNS: readonly ColumnSpec[] = [
  { key: 'avatar', literalLabel: '', defaultWidth: 56, min: 48, max: 100 },
  { key: 'nickname', labelKey: 'admin.ui.nickname', defaultWidth: 180, min: 100, max: 420 },
  { key: 'uid', literalLabel: 'UID', defaultWidth: 135, min: 90, max: 260 },
  { key: 'gender', labelKey: 'admin.ui.gender', defaultWidth: 72, min: 56, max: 140 },
  { key: 'location', labelKey: 'admin.ui.location', defaultWidth: 130, min: 80, max: 320 },
  { key: 'following', labelKey: 'admin.ui.following', defaultWidth: 88, min: 64, max: 180 },
  { key: 'followers', labelKey: 'admin.ui.followersLabel', defaultWidth: 96, min: 64, max: 180 },
  { key: 'level', labelKey: 'admin.ui.level', defaultWidth: 76, min: 56, max: 140 },
  { key: 'verified', labelKey: 'admin.ui.verified', defaultWidth: 88, min: 64, max: 180 },
  { key: 'collectedAt', labelKey: 'admin.ui.collectedAt', defaultWidth: 160, min: 110, max: 280 },
];

const COL_WIDTHS_STORAGE_KEY = 'weibogroup.admin.users.colWidths.v1';

function defaultColWidths(): Record<ColumnKey, number> {
  return Object.fromEntries(COLUMNS.map((c) => [c.key, c.defaultWidth])) as Record<ColumnKey, number>;
}

function clampColWidth(spec: ColumnSpec, raw: number): number {
  if (!Number.isFinite(raw)) return spec.defaultWidth;
  return Math.min(spec.max, Math.max(spec.min, Math.round(raw)));
}

function loadColWidths(): Record<ColumnKey, number> {
  const widths = defaultColWidths();
  try {
    const saved = localStorage.getItem(COL_WIDTHS_STORAGE_KEY);
    if (!saved) return widths;
    const parsed: unknown = JSON.parse(saved);
    if (!parsed || typeof parsed !== 'object') return widths;
    const record = parsed as Record<string, unknown>;
    for (const spec of COLUMNS) {
      const value = record[spec.key];
      if (typeof value === 'number') widths[spec.key] = clampColWidth(spec, value);
    }
  } catch {
    /* ignore storage errors */
  }
  return widths;
}

function saveColWidths(widths: Record<ColumnKey, number>): void {
  try {
    localStorage.setItem(COL_WIDTHS_STORAGE_KEY, JSON.stringify(widths));
  } catch {
    /* ignore storage errors */
  }
}

const colWidths = ref<Record<ColumnKey, number>>(loadColWidths());
const resizingCol = ref<ColumnKey | null>(null);
let dragSession: { key: ColumnKey; spec: ColumnSpec; startX: number; startWidth: number } | null = null;

function startColResize(key: ColumnKey, event: PointerEvent): void {
  if (event.button !== 0) return;
  const spec = COLUMNS.find((c) => c.key === key);
  if (!spec) return;
  const handle = event.currentTarget as HTMLElement | null;
  handle?.setPointerCapture?.(event.pointerId);
  resizingCol.value = key;
  dragSession = { key, spec, startX: event.clientX, startWidth: colWidths.value[key] };
}

function moveColResize(event: PointerEvent): void {
  if (!dragSession) return;
  const next = clampColWidth(dragSession.spec, dragSession.startWidth + (event.clientX - dragSession.startX));
  colWidths.value = { ...colWidths.value, [dragSession.key]: next };
}

function finishColResize(event: PointerEvent): void {
  if (!dragSession) return;
  const handle = event.currentTarget as HTMLElement | null;
  if (handle?.hasPointerCapture?.(event.pointerId)) {
    handle.releasePointerCapture(event.pointerId);
  }
  dragSession = null;
  resizingCol.value = null;
  saveColWidths(colWidths.value);
}

function resetColWidth(key: ColumnKey): void {
  const spec = COLUMNS.find((c) => c.key === key);
  if (!spec) return;
  colWidths.value = { ...colWidths.value, [key]: spec.defaultWidth };
  saveColWidths(colWidths.value);
}
</script>

<template>
  <div class="users-view">
    <div class="users-toolbar">
      <div class="filters">
        <label class="admin-field">
          <span class="admin-field-label">{{ $t('admin.ui.accountSection') }}</span>
          <select v-model="selectedAccountId" class="filter-select admin-control">
            <option value="">{{ $t('admin.ui.allAccounts') }}</option>
            <option v-for="a in accounts" :key="a.accountId" :value="a.accountId">
              {{ a.screenName ?? a.label ?? a.accountId }}
            </option>
          </select>
        </label>
        <label class="admin-field">
          <span class="admin-field-label">{{ $t('admin.ui.groupSection') }}</span>
          <select
            v-model="selectedGroupId"
            class="filter-select admin-control"
            :disabled="!selectedAccountId"
          >
            <option value="">{{ $t('admin.ui.allGroups') }}</option>
            <option v-for="g in groups" :key="g.groupId" :value="g.groupId">{{ g.name }}</option>
          </select>
        </label>
        <label class="admin-field search-field">
          <span class="admin-field-label">{{ $t('admin.ui.search') }}</span>
          <input
            v-model="searchQuery"
            type="search"
            :placeholder="$t('admin.ui.searchUsers')"
            class="search-input admin-control"
          />
        </label>
      </div>
      <div class="pager">
        <span class="pager-info">{{
          searchQuery.trim()
            ? $t('admin.ui.resultCount', { filtered: filtered.length, total })
            : $t('admin.ui.totalItems', { count: total })
        }}</span>
        <button type="button" :disabled="offset === 0 || loading" @click="prevPage">‹</button>
        <span>{{ offset + 1 }}–{{ Math.min(offset + PAGE, total) }}</span>
        <button type="button" :disabled="offset + PAGE >= total || loading" @click="nextPage">›</button>
      </div>
    </div>

    <div v-if="loading" class="loading-state">{{ $t('common.loading') }}</div>
    <div v-else-if="errorMsg" class="empty-state error-state">{{ errorMsg }}</div>
    <div v-else-if="!filtered.length" class="empty-state">{{ $t('admin.ui.noData') }}</div>
    <div v-else class="users-table-wrap">
      <table class="users-table">
        <colgroup>
          <col v-for="col in COLUMNS" :key="col.key" :style="{ width: `${colWidths[col.key]}px` }" />
        </colgroup>
        <thead>
          <tr>
            <th v-for="col in COLUMNS" :key="col.key" :data-col="col.key">
              <span class="th-label">{{ col.labelKey ? $t(col.labelKey) : col.literalLabel }}</span>
              <span
                class="col-resize-handle"
                :class="{ active: resizingCol === col.key }"
                role="separator"
                aria-orientation="vertical"
                :title="$t('viewer.columnResizeHint')"
                @pointerdown.stop.prevent="startColResize(col.key, $event)"
                @pointermove="moveColResize"
                @pointerup="finishColResize"
                @pointercancel="finishColResize"
                @lostpointercapture="finishColResize"
                @dblclick.stop.prevent="resetColWidth(col.key)"
              ></span>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="u in filtered" :key="u.uid" class="user-row" @click="selectedProfile = u">
            <td class="avatar-cell">
              <img
                class="row-avatar"
                :src="
                  proxiedAvatarUrl(selectedAccountId || (accounts[0]?.accountId ?? ''), u.avatarUrl) ||
                  fallbackAvatar(u.screenName)
                "
                :alt="u.screenName ?? u.uid"
              />
            </td>
            <td>
              <span class="row-name">{{ u.screenName ?? u.uid }}</span>
              <span v-if="u.verified" class="badge-v">V</span>
            </td>
            <td class="uid-cell">{{ u.uid }}</td>
            <td>{{ genderLabel(u.gender) }}</td>
            <td>{{ u.location ?? '-' }}</td>
            <td>{{ fmt(u.friendsCount) }}</td>
            <td>{{ fmt(u.followersCount) }}</td>
            <td>{{ u.weiboLevel != null ? `Lv.${u.weiboLevel}` : '-' }}</td>
            <td>
              <span v-if="u.verified" class="verified-badge">{{ $t('admin.ui.verifiedBadge') }}</span>
              <span v-else class="unverified">-</span>
            </td>
            <td class="time-cell">{{ u.scrapedAt ? formatTime(u.scrapedAt) : '-' }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <UserProfileModal
      v-if="selectedProfile"
      :profile="selectedProfile"
      :account-id="selectedAccountId || (accounts[0]?.accountId ?? '')"
      @close="selectedProfile = null"
    />
  </div>
</template>

<style scoped>
.users-view {
  display: grid;
  gap: 12px;
}

.users-toolbar {
  display: flex;
  align-items: end;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.filters {
  display: grid;
  grid-template-columns: minmax(160px, 0.8fr) minmax(160px, 0.8fr) minmax(220px, 1.4fr);
  gap: 8px;
  flex: 1;
}

.search-input {
  min-width: 160px;
}

.pager {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  flex-shrink: 0;
}

.pager-info {
  color: var(--color-muted);
}

.pager button {
  border: 1px solid var(--color-line);
  background: var(--color-panel);
  color: var(--color-ink);
  border-radius: 5px;
  padding: 3px 10px;
  font-size: 16px;
  font-weight: 700;
  line-height: 1;
}

.pager button:disabled {
  opacity: 0.4;
  pointer-events: none;
}

@media (max-width: 900px) {
  .filters {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .search-field {
    grid-column: 1 / -1;
  }
}

@media (max-width: 560px) {
  .filters {
    grid-template-columns: 1fr;
  }
  .search-field {
    grid-column: auto;
  }
  .pager {
    width: 100%;
    justify-content: space-between;
  }
}

.loading-state,
.empty-state {
  text-align: center;
  padding: 40px;
  color: var(--color-muted);
  font-size: 13px;
}
.error-state {
  color: var(--color-warn);
}

.users-table-wrap {
  max-height: 540px;
  overflow: auto;
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-panel);
}

.users-table {
  width: max-content;
  min-width: 100%;
  table-layout: fixed;
  border-collapse: collapse;
  font-size: 13px;
}

.users-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  text-align: left;
  padding: 10px 14px 10px 12px;
  color: var(--color-muted);
  font-weight: 600;
  font-size: 12px;
  border-bottom: 1px solid var(--color-line);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  background: var(--color-wash);
  user-select: none;
}

.th-label {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
}

.col-resize-handle {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: 8px;
  cursor: col-resize;
  touch-action: none;
  z-index: 2;
}

.col-resize-handle::after {
  content: '';
  position: absolute;
  top: 6px;
  bottom: 6px;
  right: 2px;
  width: 2px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-line) 80%, transparent);
  transition: background 120ms ease;
}

.col-resize-handle:hover::after,
.col-resize-handle.active::after {
  background: var(--color-accent);
}

.users-table th:first-child {
  border-radius: 12px 0 0 0;
}
.users-table th:last-child {
  border-radius: 0 12px 0 0;
}

.user-row {
  cursor: pointer;
  border-bottom: 1px solid var(--color-line);
  transition: background 100ms;
}

.user-row:last-child {
  border-bottom: none;
}
.user-row:hover {
  background: var(--color-wash);
}

.users-table td {
  padding: 8px 12px;
  vertical-align: middle;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.users-table td.avatar-cell {
  padding: 8px 10px;
  overflow: visible;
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
  margin: 0 auto;
  background: var(--color-wash);
}

.row-name {
  font-weight: 500;
}

.badge-v {
  display: inline-block;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-size: 9px;
  font-weight: 700;
  border-radius: 999px;
  padding: 1px 4px;
  margin-left: 4px;
  vertical-align: middle;
}

.uid-cell {
  color: var(--color-muted);
  font-family: monospace;
  font-size: 12px;
}

.verified-badge {
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  font-weight: 600;
}

.unverified {
  color: var(--color-muted);
}
.time-cell {
  color: var(--color-muted);
  font-size: 12px;
}
</style>
