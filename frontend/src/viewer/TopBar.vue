<script setup lang="ts">
import { ref } from 'vue';
import SearchBox from './SearchBox.vue';
import LocaleSwitcher from '../components/LocaleSwitcher.vue';
import type { SearchResult } from '../types';

const props = defineProps<{
  title: string;
  meta: string;
  accountId: string | null;
  groupId: string | null;
}>();

const emit = defineEmits<{
  (e: 'navigate', result: SearchResult, sourceQuery: string): void;
  (e: 'query-change', q: string): void;
  (e: 'jump-to-date', date: string): void;
  (e: 'jump-to-message-id', messageId: string): void;
}>();

const searchBoxRef = ref<InstanceType<typeof SearchBox> | null>(null);
const jumpDate = ref('');
const jumpMessageId = ref('');

function focusSearch(select = true): void {
  searchBoxRef.value?.focus(select);
}

function onJump(): void {
  if (!jumpDate.value || !props.accountId || !props.groupId) return;
  emit('jump-to-date', jumpDate.value);
}

function onJumpToMessageId(): void {
  const trimmed = jumpMessageId.value.trim();
  if (!trimmed || !props.accountId || !props.groupId) return;
  emit('jump-to-message-id', trimmed);
}

defineExpose({ focusSearch });
</script>

<template>
  <header class="topbar">
    <div>
      <nav class="page-nav">
        <a href="/" class="nav-link active">{{ $t('common.messages') }}</a>
        <a href="/admin" class="nav-link">{{ $t('common.admin') }}</a>
      </nav>
      <h1>{{ title }}</h1>
      <p class="meta">{{ meta }}</p>
    </div>
    <div class="search-row">
      <div class="date-jump" :class="{ disabled: !accountId || !groupId }">
        <input
          v-model="jumpDate"
          type="date"
          class="date-input"
          :disabled="!accountId || !groupId"
          :title="$t('viewer.jumpToDate')"
          @keydown.enter="onJump"
        />
        <button
          class="jump-btn"
          :disabled="!jumpDate || !accountId || !groupId"
          :title="$t('viewer.jumpToFirstOnDate')"
          @click="onJump"
        >{{ $t('viewer.jump') }}</button>
      </div>
      <div class="id-jump" :class="{ disabled: !accountId || !groupId }">
        <input
          v-model="jumpMessageId"
          type="text"
          class="id-input"
          :placeholder="$t('viewer.messageIdPlaceholder')"
          :disabled="!accountId || !groupId"
          :title="$t('viewer.jumpToMessageId')"
          @keydown.enter="onJumpToMessageId"
        />
        <button
          class="jump-btn"
          :disabled="!jumpMessageId.trim() || !accountId || !groupId"
          :title="$t('viewer.jumpToMessageId')"
          @click="onJumpToMessageId"
        >{{ $t('viewer.jump') }}</button>
      </div>
      <SearchBox
        ref="searchBoxRef"
        :account-id="accountId"
        :group-id="groupId"
        @navigate="(r, sq) => emit('navigate', r, sq)"
        @query-change="emit('query-change', $event)"
      />
      <LocaleSwitcher />
    </div>
  </header>
</template>

<style scoped>
.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 24px 12px;
  border-bottom: 1px solid var(--color-line);
  background: var(--color-panel);
}

.page-nav {
  display: flex;
  gap: 3px;
  margin-bottom: 7px;
}

/* Ink filter-pill: the active section is set solid ink, like D's 全部/关注 filter. */
.nav-link {
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--color-muted);
  text-decoration: none;
  padding: 3px 10px;
  font-size: 11.5px;
  font-weight: 500;
  transition: background 140ms ease, color 140ms ease;
}

.nav-link:hover:not(.active) {
  background: var(--color-wash);
  color: var(--color-ink);
}

.nav-link.active {
  background: var(--color-ink);
  color: var(--color-panel);
  font-weight: 500;
}

.meta {
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10.5px;
  margin-top: 2px;
}

.search-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: min(400px, 40vw);
}

.date-jump {
  display: flex;
  align-items: center;
  gap: 0;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  overflow: hidden;
  background: var(--color-surface);
  flex-shrink: 0;
}

.date-jump.disabled {
  opacity: 0.45;
}

.id-jump {
  display: flex;
  align-items: center;
  gap: 0;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  overflow: hidden;
  background: var(--color-surface);
  flex-shrink: 0;
}

.id-jump.disabled {
  opacity: 0.45;
}

.id-input {
  border: none;
  outline: none;
  background: transparent;
  color: var(--color-ink);
  font-size: 12px;
  font-family: var(--font-family-mono);
  padding: 5px 8px;
  width: 130px;
}

.id-input::placeholder {
  font-family: var(--font-family-base);
  color: var(--color-muted);
}

.id-input:disabled {
  cursor: default;
}

.date-input {
  border: none;
  outline: none;
  background: transparent;
  color: var(--color-ink);
  font-size: 12px;
  padding: 5px 8px;
  width: 126px;
  cursor: pointer;
}

.date-input:disabled {
  cursor: default;
}

.jump-btn {
  border: none;
  border-left: 1px solid var(--color-line);
  background: transparent;
  color: var(--color-muted);
  font-size: 12px;
  font-weight: 500;
  padding: 5px 10px;
  transition: background 120ms, color 120ms;
  white-space: nowrap;
}

.jump-btn:hover:not(:disabled) {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.jump-btn:disabled {
  opacity: 0.5;
}
</style>
