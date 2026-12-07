<script setup lang="ts">
import { defineAsyncComponent, onUnmounted, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import type { UserProfile } from '../types';
import { listGroupMembers } from '../api/accounts';
import { fallbackAvatar } from '../utils/format';
import { proxiedAvatarUrl } from '../utils/assets';
import { createLatestTask } from '../utils/latest-task';
import { localizedError } from '../utils/api';

const UserProfileModal: typeof import('./UserProfileModal.vue').default = defineAsyncComponent(
  () => import('./UserProfileModal.vue'),
);

const props = defineProps<{ accountId: string; groupId: string; groupName: string }>();

const PAGE = 50 satisfies number;
const members = ref<UserProfile[]>([]);
const total = ref<number>(0);
const offset = ref<number>(0);
const loading = ref<boolean>(false);
const errorMsg = ref<string>('');
const selectedProfile = ref<UserProfile | null>(null);
const { t, locale }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const request = createLatestTask({
  load: (signal) => {
    const params: URLSearchParams = new URLSearchParams({
      limit: String(PAGE),
      offset: String(offset.value),
    });
    return listGroupMembers(props.accountId, props.groupId, params, signal);
  },
  commit: (data) => {
    members.value = data.members;
    total.value = data.total;
  },
  error: (err) => {
    members.value = [];
    total.value = 0;
    errorMsg.value = localizedError(err, 'admin.ui.membersLoadFailed');
  },
  pending: (value) => {
    loading.value = value;
    if (value) errorMsg.value = '';
  },
});

const load: () => Promise<void> = request.run;
onUnmounted(request.cancel);

watch(
  () => [props.accountId, props.groupId],
  () => {
    offset.value = 0;
    load();
  },
  { immediate: true },
);

function prevPage(): void {
  offset.value = Math.max(0, offset.value - PAGE);
  load();
}
function nextPage(): void {
  if (offset.value + PAGE < total.value) {
    offset.value += PAGE;
    load();
  }
}

function genderIcon(g: string | undefined): string {
  if (g === 'm') return '♂';
  if (g === 'f') return '♀';
  return '';
}

function trimOneDecimal(value: number): string {
  return value.toFixed(1).replace(/\.0$/, '');
}

function formatFollowers(count: number): string {
  if (count < 10000) return t('admin.ui.followers', { count });
  if (locale.value === 'zh-CN') {
    return t('admin.ui.followersCompact', { count: trimOneDecimal(count / 10000) });
  }
  return t('admin.ui.followersCompact', { count: trimOneDecimal(count / 1000) });
}
</script>

<template>
  <div class="members-panel">
    <div class="panel-head">
      <span class="panel-title">{{ $t('admin.ui.membersCount', { group: groupName, count: total }) }}</span>
      <div class="panel-pager">
        <button :disabled="offset === 0 || loading" @click="prevPage">‹</button>
        <span>{{ offset + 1 }}–{{ Math.min(offset + PAGE, total) }}</span>
        <button :disabled="offset + PAGE >= total || loading" @click="nextPage">›</button>
      </div>
    </div>

    <div v-if="loading" class="panel-loading">{{ $t('common.loading') }}</div>
    <div v-else-if="errorMsg" class="panel-empty panel-error">{{ errorMsg }}</div>
    <div v-else-if="!members.length" class="panel-empty">{{ $t('admin.ui.membersEmpty') }}</div>
    <div v-else class="member-table">
      <div v-for="m in members" :key="m.uid" class="member-row" @click="selectedProfile = m">
        <img
          class="member-avatar"
          :src="proxiedAvatarUrl(accountId, m.avatarUrl) || fallbackAvatar(m.screenName)"
          :alt="m.screenName ?? m.uid"
        />
        <div class="member-info">
          <span class="member-name">{{ m.screenName ?? m.uid }}</span>
          <span v-if="m.verified" class="badge-v">V</span>
          <span v-if="genderIcon(m.gender)" class="member-gender" :class="m.gender">{{
            genderIcon(m.gender)
          }}</span>
        </div>
        <div class="member-meta">
          <span v-if="m.location" class="meta-tag">{{ m.location }}</span>
          <span v-if="m.weiboLevel != null" class="meta-tag">Lv.{{ m.weiboLevel }}</span>
          <span v-if="m.followersCount != null" class="meta-tag">{{
            formatFollowers(m.followersCount)
          }}</span>
        </div>
      </div>
    </div>

    <UserProfileModal
      v-if="selectedProfile"
      :profile="selectedProfile"
      :account-id="accountId"
      @close="selectedProfile = null"
    />
  </div>
</template>

<style scoped>
.members-panel {
  border-top: 1px solid var(--color-line);
  padding-top: 10px;
  display: grid;
  gap: 8px;
}

.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.panel-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--color-muted);
}

.panel-pager {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--color-muted);
}

.panel-pager button {
  border: 1px solid var(--color-line);
  background: var(--color-panel);
  color: var(--color-ink);
  border-radius: 5px;
  padding: 2px 8px;
  font-size: 14px;
  font-weight: 700;
  line-height: 1.2;
}

.panel-pager button:disabled {
  opacity: 0.4;
  pointer-events: none;
}

.panel-loading,
.panel-empty {
  text-align: center;
  color: var(--color-muted);
  font-size: 12px;
  padding: 16px 0;
}
.panel-error {
  color: var(--color-warn);
}

.member-table {
  display: grid;
  gap: 4px;
  max-height: 380px;
  overflow-y: auto;
}

.member-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  border-radius: 7px;
  cursor: pointer;
  transition: background 120ms;
}

.member-row:hover {
  background: var(--color-wash);
}

.member-avatar {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  object-fit: cover;
  flex-shrink: 0;
  background: var(--color-wash);
}

.member-info {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 100px;
  flex-shrink: 0;
}

.member-name {
  font-size: 13px;
  font-weight: 500;
}

.badge-v {
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-size: 9px;
  font-weight: 700;
  border-radius: 999px;
  padding: 1px 4px;
}

.member-gender {
  font-size: 12px;
}
.member-gender.m {
  color: #3b82f6;
}
.member-gender.f {
  color: #ec4899;
}

.member-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
}

.meta-tag {
  font-size: 11px;
  color: var(--color-muted);
  background: var(--color-line);
  border-radius: 4px;
  padding: 1px 6px;
}
</style>
