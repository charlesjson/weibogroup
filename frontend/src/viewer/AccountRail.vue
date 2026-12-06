<script setup lang="ts">
import { ref } from 'vue';
import ThemeSwitcher from '../components/ThemeSwitcher.vue';
import UserSessionMenu from '../auth/UserSessionMenu.vue';
import { fallbackAvatar } from '../utils/format';
import { proxiedAvatarUrl } from '../utils/assets';
import type { Account } from '../types';

const props = defineProps<{ accounts: Account[]; activeAccountId: string | null }>();
const emit = defineEmits<{
  (e: 'select', accountId: string): void;
  (e: 'collapsed-change', collapsed: boolean): void;
  (e: 'reorder', accountIds: string[]): void;
  (e: 'rescan', account: Account): void;
}>();

const collapsed = ref<boolean>(false);
const draggedAccountId = ref<string | null>(null);
const dropTarget = ref<{ accountId: string; position: 'before' | 'after' } | null>(null);

function onDragStart(event: DragEvent, accountId: string): void {
  draggedAccountId.value = accountId;
  dropTarget.value = null;
  event.dataTransfer?.setData('text/plain', accountId);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
}

function onDragOver(event: DragEvent, accountId: string): void {
  const dragged: string | null = draggedAccountId.value;
  if (!dragged || dragged === accountId) return;
  const row = event.currentTarget as HTMLElement | null;
  const rect: DOMRect | undefined = row?.getBoundingClientRect();
  const position: 'before' | 'after' =
    rect && event.clientY > rect.top + rect.height / 2 ? 'after' : 'before';
  dropTarget.value = { accountId, position };
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
}

function onDrop(accountId: string): void {
  const dragged: string | null = draggedAccountId.value;
  const target: typeof dropTarget.value = dropTarget.value;
  draggedAccountId.value = null;
  dropTarget.value = null;
  if (!dragged || dragged === accountId) return;

  const accountIds: string[] = props.accounts.map((account) => account.accountId);
  const sourceIndex: number = accountIds.indexOf(dragged);
  if (sourceIndex < 0) return;
  accountIds.splice(sourceIndex, 1);

  const targetIndex: number = accountIds.indexOf(accountId);
  if (targetIndex < 0) return;
  const insertIndex: number = target?.position === 'after' ? targetIndex + 1 : targetIndex;
  accountIds.splice(insertIndex, 0, dragged);
  emit('reorder', accountIds);
}

function onDragEnd(): void {
  draggedAccountId.value = null;
  dropTarget.value = null;
}

function toggle(): void {
  collapsed.value = !collapsed.value;
  emit('collapsed-change', collapsed.value);
}
</script>

<template>
  <aside class="account-rail" :class="{ collapsed }">
    <div class="rail-head">
      <div v-if="!collapsed" class="rail-brand">
        <span class="rail-logo" aria-hidden="true">W</span>
        <span class="rail-title">{{ $t('viewer.accounts') }}</span>
      </div>
      <button
        type="button"
        class="icon-button"
        @click="toggle"
        :title="collapsed ? $t('viewer.expand') : $t('viewer.collapse')"
      >
        {{ collapsed ? '⇥' : '⇤' }}
      </button>
    </div>

    <div class="account-list">
      <div
        v-for="account in accounts"
        :key="account.accountId"
        class="account-row"
        :class="{
          dragging: draggedAccountId === account.accountId,
          'drop-before': dropTarget?.accountId === account.accountId && dropTarget.position === 'before',
          'drop-after': dropTarget?.accountId === account.accountId && dropTarget.position === 'after',
        }"
        draggable="true"
        @dragstart="onDragStart($event, account.accountId)"
        @dragover.prevent="onDragOver($event, account.accountId)"
        @drop.prevent="onDrop(account.accountId)"
        @dragend="onDragEnd"
      >
        <button
          type="button"
          class="account-button"
          :class="{ active: account.accountId === activeAccountId, offline: account.online === false }"
          :title="
            (account.screenName ?? account.label ?? account.accountId) +
            (account.online === false ? ` (${$t('viewer.offline')})` : '')
          "
          @click="emit('select', account.accountId)"
        >
          <span class="avatar-wrap">
            <img
              class="avatar"
              :src="
                proxiedAvatarUrl(account.accountId, account.avatarUrl) ||
                fallbackAvatar(account.screenName ?? account.label ?? account.accountId)
              "
              :alt="account.screenName ?? account.accountId"
            />
            <span class="status-dot" :class="{ online: account.online !== false }" aria-hidden="true"></span>
          </span>
          <div v-if="!collapsed" class="account-text">
            <div class="account-name">{{ account.screenName ?? account.label ?? account.accountId }}</div>
            <div class="account-meta">
              {{
                $t('viewer.accountStats', {
                  groups: account.groupCount ?? 0,
                  messages: account.messageCount ?? 0,
                })
              }}
            </div>
          </div>
        </button>
        <button
          v-if="!collapsed && account.online === false"
          type="button"
          class="account-rescan-btn"
          :aria-label="
            $t('admin.ui.onboarding.rescanTarget', {
              account: account.screenName ?? account.label ?? account.accountId,
            })
          "
          @click.stop="emit('rescan', account)"
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <rect x="3" y="3" width="7" height="7" rx="1" />
            <rect x="14" y="3" width="7" height="7" rx="1" />
            <rect x="3" y="14" width="7" height="7" rx="1" />
            <path d="M14 14h3v3h-3zM20 14v7M14 20h3M20 14h1" />
          </svg>
          <span>{{ $t('viewer.rescanAccount') }}</span>
        </button>
      </div>
    </div>

    <div class="rail-footer">
      <ThemeSwitcher :compact="collapsed" inverted />
      <a href="/admin" class="rail-admin-link" :title="$t('common.admin')" :aria-label="$t('common.admin')">
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path
            d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
          />
          <circle cx="12" cy="12" r="3" />
        </svg>
        <span v-if="!collapsed">{{ $t('common.admin') }}</span>
      </a>
      <UserSessionMenu :compact="collapsed" inverted />
    </div>
  </aside>
</template>

<style scoped>
.account-rail {
  display: flex;
  flex-direction: column;
  min-width: 0;
  height: 100%;
  background: var(--rail-bg);
  border-right: 1px solid var(--rail-border);
  padding: 12px 10px;
  overflow: hidden;
  transition: width 200ms ease;
}

.account-rail.collapsed {
  width: 60px;
  padding: 12px 8px;
}

.rail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 30px;
  padding: 0 4px 4px;
}

.account-rail.collapsed .rail-head {
  justify-content: center;
  padding: 0 0 4px;
}

.rail-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.rail-logo {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-size: 12px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.rail-title {
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--rail-muted);
}

.icon-button {
  flex-shrink: 0;
  width: 26px;
  height: 26px;
  border: 1px solid var(--rail-border);
  border-radius: 7px;
  background: transparent;
  color: var(--rail-muted);
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  transition:
    background 140ms ease,
    border-color 140ms ease,
    color 140ms ease;
}

.icon-button:hover {
  background: var(--rail-hover);
  color: var(--rail-text);
}

.account-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin-top: 8px;
  overflow-y: auto;
  flex: 1;
}

.account-row {
  position: relative;
  cursor: grab;
}

.account-row.dragging {
  cursor: grabbing;
  opacity: 0.5;
}

.account-row.drop-before::before,
.account-row.drop-after::after {
  content: '';
  position: absolute;
  left: 6px;
  right: 6px;
  z-index: 2;
  height: 2px;
  border-radius: 999px;
  background: var(--color-accent);
}

.account-row.drop-before::before {
  top: -1px;
}

.account-row.drop-after::after {
  bottom: -1px;
}

.account-button {
  position: relative;
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr);
  gap: 10px;
  align-items: center;
  width: 100%;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: var(--rail-text);
  padding: 7px 8px;
  text-align: left;
  cursor: pointer;
  transition:
    background 140ms ease,
    box-shadow 140ms ease,
    color 140ms ease;
}

.account-rail.collapsed .account-button {
  grid-template-columns: 34px;
  justify-content: center;
  padding: 6px;
}

.account-button:hover:not(.active) {
  background: var(--rail-hover);
}

.account-button.active {
  background: var(--rail-active);
  color: var(--color-ink);
  box-shadow: var(--shadow-card);
}

.account-button.active::before {
  content: '';
  position: absolute;
  left: 0;
  top: 8px;
  bottom: 8px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--color-accent);
}

.account-button.offline {
  opacity: 0.52;
  filter: grayscale(0.75);
}

.account-button.offline:hover:not(.active) {
  opacity: 0.75;
}

.account-rescan-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  width: calc(100% - 16px);
  margin: 4px 8px 6px;
  padding: 5px 10px;
  border: 1px solid var(--color-accent);
  border-radius: 7px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 2px 6px color-mix(in srgb, var(--color-accent) 26%, transparent);
  transition:
    background 140ms ease,
    border-color 140ms ease,
    transform 120ms ease;
}

.account-rescan-btn:hover {
  background: var(--color-accent-h, var(--color-accent));
  border-color: var(--color-accent-h, var(--color-accent));
}

.account-rescan-btn:active {
  transform: scale(0.98);
}

.avatar-wrap {
  position: relative;
  width: 34px;
  height: 34px;
  flex-shrink: 0;
}

.avatar {
  width: 34px;
  height: 34px;
  border: 1px solid var(--rail-border);
  border-radius: 50%;
  background: var(--rail-hover);
  object-fit: cover;
  display: block;
}

.status-dot {
  position: absolute;
  right: -1px;
  bottom: -1px;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: var(--rail-muted);
  border: 2px solid var(--rail-bg);
}

.status-dot.online {
  background: var(--color-ok);
}

.account-text {
  min-width: 0;
}

.account-name {
  font-weight: 600;
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.account-meta {
  color: var(--rail-muted);
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.rail-footer {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 8px;
  margin-top: 8px;
  border-top: 1px solid var(--rail-border);
}

.account-rail.collapsed .rail-footer {
  align-items: center;
}

.rail-admin-link {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 30px;
  padding: 0 9px;
  border-radius: 7px;
  color: var(--rail-muted);
  text-decoration: none;
  font-size: 12px;
  font-weight: 500;
  transition:
    background 140ms ease,
    color 140ms ease;
}

.account-rail.collapsed .rail-admin-link {
  width: 32px;
  height: 32px;
  padding: 0;
  justify-content: center;
}

.rail-admin-link:hover {
  background: var(--rail-hover);
  color: var(--rail-text);
}
</style>
