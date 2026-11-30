<script setup lang="ts">
import { ref } from 'vue';
import { fallbackAvatar } from '../utils/format';
import { proxiedAvatarUrl } from '../utils/assets';
import type { Account } from '../types';

const props = defineProps<{ accounts: Account[]; activeAccountId: string | null }>();
const emit = defineEmits<{
  (e: 'select', accountId: string): void;
  (e: 'collapsed-change', collapsed: boolean): void;
  (e: 'reorder', accountIds: string[]): void;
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
      <span v-if="!collapsed" class="rail-title">{{ $t('viewer.accounts') }}</span>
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
          <img
            class="avatar"
            :src="
              proxiedAvatarUrl(account.accountId, account.avatarUrl) ||
              fallbackAvatar(account.screenName ?? account.label ?? account.accountId)
            "
            :alt="account.screenName ?? account.accountId"
          />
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
      </div>
    </div>
  </aside>
</template>

<style scoped>
/* The dark ink rail — constant in both light and dark themes. */
.account-rail {
  display: flex;
  flex-direction: column;
  min-width: 0;
  background: var(--rail-bg);
  padding: 14px 10px;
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
  padding: 0 4px;
}

.rail-title {
  font-family: var(--font-family-mono);
  font-size: 9px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.16em;
  color: var(--rail-muted);
}

.icon-button {
  flex-shrink: 0;
  width: 28px;
  height: 28px;
  border: 1px solid var(--rail-active);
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
  border-color: var(--rail-active);
  color: var(--rail-text);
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
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--rail-text);
  padding: 7px 8px;
  text-align: left;
  cursor: pointer;
  transition:
    background 140ms ease,
    color 140ms ease;
}

.account-row {
  position: relative;
  cursor: grab;
}

.account-row.dragging {
  cursor: grabbing;
  opacity: 0.52;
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

.account-button:hover:not(.active) {
  background: var(--rail-hover);
}
.account-button.active {
  background: var(--rail-active);
  color: #f3efe5;
  box-shadow: inset 3px 0 0 var(--color-accent);
}
.account-button.offline {
  opacity: 0.45;
  filter: grayscale(0.8);
}
.account-button.offline:hover:not(.active) {
  opacity: 0.65;
}

.avatar {
  width: 34px;
  height: 34px;
  border: 1.5px solid var(--rail-active);
  border-radius: 50%;
  background: var(--rail-hover);
  object-fit: cover;
  flex-shrink: 0;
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
}
</style>
