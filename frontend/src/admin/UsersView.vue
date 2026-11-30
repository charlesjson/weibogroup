<script setup lang="ts">
import { ref, inject, computed, watch, onMounted, onUnmounted, type Ref } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import type { Account, Group, UserProfile } from '../types';
import { listAccountGroups, listGroupMembers, listUserProfiles } from '../api/accounts';
import { formatTime, fallbackAvatar } from '../utils/format';
import { proxiedAvatarUrl } from '../utils/assets';
import UserProfileModal from './UserProfileModal.vue';
import { groupDirectoryKey } from '../composables/group-directory';
import { createLatestTask } from '../utils/latest-task';
import { localizedError } from '../utils/api';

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

function fmt(n: number | undefined): string {
  if (n == null) return '-';
  return new Intl.NumberFormat(locale.value, {
    notation: n >= 10000 ? 'compact' : 'standard',
    maximumFractionDigits: 1,
  }).format(n);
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
        <thead>
          <tr>
            <th style="width: 40px"></th>
            <th>{{ $t('admin.ui.nickname') }}</th>
            <th>UID</th>
            <th>{{ $t('admin.ui.gender') }}</th>
            <th>{{ $t('admin.ui.location') }}</th>
            <th>{{ $t('admin.ui.following') }}</th>
            <th>{{ $t('admin.ui.followersLabel') }}</th>
            <th>{{ $t('admin.ui.level') }}</th>
            <th>{{ $t('admin.ui.verified') }}</th>
            <th>{{ $t('admin.ui.collectedAt') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="u in filtered" :key="u.uid" class="user-row" @click="selectedProfile = u">
            <td>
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
  overflow-x: auto;
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-panel);
}

.users-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

.users-table th {
  text-align: left;
  padding: 10px 12px;
  color: var(--color-muted);
  font-weight: 600;
  font-size: 12px;
  border-bottom: 1px solid var(--color-line);
  white-space: nowrap;
  background: var(--color-wash);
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
}

.row-avatar {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  object-fit: cover;
  display: block;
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
