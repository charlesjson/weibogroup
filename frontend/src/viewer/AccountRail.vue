<script setup lang="ts">
import { ref } from 'vue';
import { fallbackAvatar } from '../utils/format';
import { proxiedAvatarUrl } from '../utils/assets';
import type { Account } from '../types';

defineProps<{ accounts: Account[]; activeAccountId: string | null }>();
const emit = defineEmits<{
  (e: 'select', accountId: string): void;
  (e: 'collapsed-change', collapsed: boolean): void;
}>();

const collapsed = ref(false);
function toggle(): void {
  collapsed.value = !collapsed.value;
  emit('collapsed-change', collapsed.value);
}
</script>

<template>
  <aside class="account-rail" :class="{ collapsed }">
    <div class="rail-head">
      <span v-if="!collapsed" class="rail-title">{{ $t('viewer.accounts') }}</span>
      <button type="button" class="icon-button" @click="toggle" :title="collapsed ? $t('viewer.expand') : $t('viewer.collapse')">
        {{ collapsed ? '⇥' : '⇤' }}
      </button>
    </div>
    <div class="account-list">
      <button
        v-for="account in accounts"
        :key="account.accountId"
        type="button"
        class="account-button"
        :class="{ active: account.accountId === activeAccountId, offline: account.online === false }"
        :title="(account.screenName ?? account.label ?? account.accountId) + (account.online === false ? ` (${$t('viewer.offline')})` : '')"
        @click="emit('select', account.accountId)"
      >
        <img
          class="avatar"
          :src="proxiedAvatarUrl(account.accountId, account.avatarUrl) || fallbackAvatar(account.screenName ?? account.label ?? account.accountId)"
          :alt="account.screenName ?? account.accountId"
        />
        <div v-if="!collapsed" class="account-text">
          <div class="account-name">{{ account.screenName ?? account.label ?? account.accountId }}</div>
          <div class="account-meta">{{ $t('viewer.accountStats', { groups: account.groupCount ?? 0, messages: account.messageCount ?? 0 }) }}</div>
        </div>
      </button>
    </div>
  </aside>
</template>

<style scoped>
.account-rail {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 1px solid var(--color-line);
  border-radius: 14px;
  background: rgb(255 255 255 / 94%);
  box-shadow: var(--shadow-card);
  padding: 12px;
  overflow: hidden;
  transition: width 220ms ease;
}

.account-rail.collapsed {
  width: 60px;
}

.rail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 30px;
}

.rail-title {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  color: var(--color-muted);
}

.icon-button {
  flex-shrink: 0;
  width: 28px;
  height: 28px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: transparent;
  color: var(--color-muted);
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
}

.icon-button:hover {
  background: var(--color-wash);
  border-color: var(--color-line);
  color: var(--color-ink);
}

.account-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin-top: 10px;
  overflow-y: auto;
  flex: 1;
}

.account-button {
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr);
  gap: 9px;
  align-items: center;
  width: 100%;
  border: 1px solid transparent;
  border-radius: 9px;
  background: transparent;
  padding: 7px 8px;
  text-align: left;
  cursor: pointer;
  transition: background 140ms ease, border-color 140ms ease;
}

.account-button:hover:not(.active) { background: var(--color-wash); }
.account-button.active { border-color: var(--color-accent); background: var(--color-accent-soft); }
.account-button.offline { opacity: 0.45; filter: grayscale(0.8); }
.account-button.offline:hover:not(.active) { opacity: 0.65; }

.avatar {
  width: 34px;
  height: 34px;
  border: 1.5px solid var(--color-line);
  border-radius: 50%;
  background: var(--color-accent-soft);
  object-fit: cover;
  flex-shrink: 0;
}

.account-name {
  font-weight: 600;
  font-size: 13px;
}

.account-meta {
  color: var(--color-muted);
  font-size: 12px;
}
</style>
