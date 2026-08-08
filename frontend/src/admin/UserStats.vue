<script setup lang="ts">
import { onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Account, Group } from '../types';
import { localizedError } from '../utils/api';
import { statsUsers } from '../api/admin';
import { formatNumber, formatTime, fallbackAvatar } from '../utils/format';
import { proxiedAvatarUrl } from '../utils/assets';
import { useWebSocket } from '../composables/useWebSocket';
import AccountGroupFilter from './AccountGroupFilter.vue';

const props = defineProps<{ accounts: Account[]; groupsByAccount: Map<string, Group[]> }>();

interface UserStat {
  uid: string | null;
  screenName: string | null;
  msgCount: number;
  lastMessageTime: number | null;
}

const filterAccountId = ref('');
const filterGroupId = ref('');
const users = ref<UserStat[]>([]);
const loading = ref(false);
const errorMsg = ref('');
const { t } = useI18n({ useScope: 'global' });
const REALTIME_REFRESH_DELAY_MS = 100;
let loadGeneration = 0;
let realtimeRefreshTimer: number | undefined;

async function load(options: { silent?: boolean } = {}): Promise<void> {
  const accountId = filterAccountId.value;
  const groupId = filterGroupId.value;
  const generation = ++loadGeneration;
  if (!accountId) {
    users.value = [];
    errorMsg.value = '';
    loading.value = false;
    return;
  }
  if (!options.silent) loading.value = true;
  errorMsg.value = '';
  try {
    const params = new URLSearchParams({ accountId });
    if (groupId) params.set('groupId', groupId);
    const nextUsers = await statsUsers<UserStat>(params);
    if (generation !== loadGeneration || accountId !== filterAccountId.value || groupId !== filterGroupId.value) return;
    users.value = nextUsers;
  } catch (err) {
    if (generation !== loadGeneration || accountId !== filterAccountId.value || groupId !== filterGroupId.value) return;
    users.value = [];
    errorMsg.value = localizedError(err, 'admin.ui.userStatsLoadFailed');
  } finally {
    if (generation === loadGeneration) loading.value = false;
  }
}

function cancelRealtimeRefresh(): void {
  if (realtimeRefreshTimer === undefined) return;
  window.clearTimeout(realtimeRefreshTimer);
  realtimeRefreshTimer = undefined;
}

function scheduleRealtimeRefresh(): void {
  if (realtimeRefreshTimer !== undefined) return;
  realtimeRefreshTimer = window.setTimeout(() => {
    realtimeRefreshTimer = undefined;
    void load({ silent: true });
  }, REALTIME_REFRESH_DELAY_MS);
}

watch([filterAccountId, filterGroupId], () => {
  cancelRealtimeRefresh();
  void load();
});

useWebSocket((event) => {
  if (event.type !== 'group-updated' || event.accountId !== filterAccountId.value) return;
  if (filterGroupId.value && event.groupId !== filterGroupId.value) return;
  scheduleRealtimeRefresh();
});

onUnmounted(() => {
  cancelRealtimeRefresh();
  loadGeneration += 1;
});

function label(name: string | null, uid: string | null): string {
  return name || uid || t('admin.ui.unknown');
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
    </div>

    <div v-if="!filterAccountId" class="empty">{{ $t('admin.ui.selectAccountForStats') }}</div>
    <div v-else-if="loading" class="empty">{{ $t('common.loading') }}</div>
    <div v-else-if="errorMsg" class="empty error">{{ errorMsg }}</div>
    <div v-else-if="!users.length" class="empty">{{ $t('admin.ui.noData') }}</div>
    <div v-else class="table-wrap">
      <table class="stats-table">
        <thead>
          <tr>
            <th style="width:40px">#</th>
            <th style="width:36px"></th>
            <th>{{ $t('admin.ui.user') }}</th>
            <th>UID</th>
            <th class="num">{{ $t('admin.ui.postCount') }}</th>
            <th>{{ $t('admin.ui.lastPost') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(u, i) in users" :key="u.uid ?? `null-${i}`">
            <td class="rank">{{ i + 1 }}</td>
            <td>
              <img
                class="row-avatar"
                :src="proxiedAvatarUrl(filterAccountId, undefined) || fallbackAvatar(u.screenName)"
                :alt="u.screenName ?? ''"
              />
            </td>
            <td>
              <span class="row-name">{{ label(u.screenName, u.uid) }}</span>
            </td>
            <td class="uid-cell">{{ u.uid ?? '—' }}</td>
            <td class="num msg-count">{{ formatNumber(u.msgCount) }}</td>
            <td class="time-cell">{{ u.lastMessageTime ? formatTime(u.lastMessageTime) : '—' }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.user-stats { display: grid; gap: 12px; }

.controls {
  display: grid;
  grid-template-columns: repeat(2, minmax(180px, 320px));
  gap: 12px;
}

@media (max-width: 560px) {
  .controls { grid-template-columns: 1fr; }
}

.empty { text-align: center; padding: 40px; color: var(--color-muted); font-size: 13px; }
.empty.error { color: var(--color-warn); }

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

.stats-table tr:last-child td { border-bottom: none; }
.stats-table tr:hover { background: var(--color-wash); }

.rank { color: var(--color-muted); font-weight: 600; text-align: center; }

.row-avatar {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  object-fit: cover;
  display: block;
  background: var(--color-wash);
}

.row-name { font-weight: 500; }

.uid-cell { color: var(--color-muted); font-family: monospace; font-size: 12px; }

.num { text-align: right; }
.msg-count { font-weight: 700; color: var(--color-accent); font-size: 14px; }

.time-cell { color: var(--color-muted); font-size: 12px; white-space: nowrap; }
</style>
