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
  aiOpen: boolean;
}>();

const emit = defineEmits<{
  (e: 'navigate', result: SearchResult): void;
  (e: 'query-change', q: string): void;
  (e: 'query-submit', q: string): void;
  (e: 'jump-to-date', date: string): void;
  (e: 'jump-to-message-id', messageId: string): void;
  (e: 'toggle-nav', panel: 'accounts' | 'groups'): void;
  (e: 'toggle-ai'): void;
}>();

const searchBoxRef = ref<InstanceType<typeof SearchBox> | null>(null);
const jumpDate = ref('');
const jumpMessageId = ref('');
const appVersion = __APP_VERSION__;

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
    <div class="topbar-left">
      <div class="nav-buttons">
        <button
          type="button"
          class="mobile-nav-btn"
          :title="$t('viewer.accounts')"
          :aria-label="$t('viewer.accounts')"
          @click="emit('toggle-nav', 'accounts')"
        >
          ☰
        </button>
        <button
          type="button"
          class="mobile-nav-btn"
          :title="$t('viewer.groups')"
          :aria-label="$t('viewer.groups')"
          @click="emit('toggle-nav', 'groups')"
        >
          ▤
        </button>
      </div>
      <div>
        <nav class="page-nav">
          <a href="/" class="nav-link active">{{ $t('common.messages') }}</a>
          <a href="/admin" class="nav-link">{{ $t('common.admin') }}</a>
          <span class="app-version">{{ $t('common.version', { version: appVersion }) }}</span>
        </nav>
        <h1>{{ title }}</h1>
        <p class="meta">{{ meta }}</p>
      </div>
    </div>
    <div class="search-row">
      <button
        type="button"
        class="ai-toggle-btn"
        :class="{ active: aiOpen }"
        :title="$t(aiOpen ? 'viewer.aiCollapse' : 'viewer.aiExpand')"
        :aria-label="$t(aiOpen ? 'viewer.aiCollapse' : 'viewer.aiExpand')"
        :aria-expanded="aiOpen"
        aria-controls="viewer-ai-panel"
        @click="emit('toggle-ai')"
      >
        AI
      </button>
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
        >
          {{ $t('viewer.jump') }}
        </button>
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
        >
          {{ $t('viewer.jump') }}
        </button>
      </div>
      <SearchBox
        ref="searchBoxRef"
        :account-id="accountId"
        :group-id="groupId"
        @navigate="(r) => emit('navigate', r)"
        @query-change="emit('query-change', $event)"
        @query-submit="emit('query-submit', $event)"
      />
      <LocaleSwitcher />
    </div>
  </header>
</template>

<style scoped>
.topbar {
  display: flex;
  flex-wrap: wrap;
  min-width: 0;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 24px 12px;
  border-bottom: 1px solid var(--color-line);
  background: var(--color-panel);
}

.topbar-left {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
}

.nav-buttons {
  display: none;
  gap: 6px;
}

.mobile-nav-btn {
  width: 34px;
  height: 34px;
  flex-shrink: 0;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 15px;
  line-height: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.mobile-nav-btn:active {
  background: var(--color-wash);
}

.ai-toggle-btn {
  flex-shrink: 0;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.04em;
  cursor: pointer;
  transition:
    background 140ms ease,
    border-color 140ms ease,
    color 140ms ease;
}

.ai-toggle-btn:hover {
  background: var(--color-wash);
  color: var(--color-ink);
}

.ai-toggle-btn.active {
  background: var(--color-ink);
  border-color: var(--color-ink);
  color: var(--color-panel);
}

.page-nav {
  display: flex;
  align-items: center;
  gap: 3px;
  margin-bottom: 7px;
}

.app-version {
  margin-left: 5px;
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10px;
  white-space: nowrap;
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
  transition:
    background 140ms ease,
    color 140ms ease;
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
  flex-wrap: wrap;
  max-width: 100%;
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
  font-family: var(--font-family-ui);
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
  transition:
    background 120ms,
    color 120ms;
  white-space: nowrap;
}

.jump-btn:hover:not(:disabled) {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.jump-btn:disabled {
  opacity: 0.5;
}

@media (max-width: 960px) {
  .topbar {
    flex-direction: column;
    align-items: stretch;
    gap: 10px;
    padding: 10px 12px;
    padding-bottom: calc(10px + env(safe-area-inset-bottom));
  }

  .topbar-left {
    gap: 10px;
  }

  .nav-buttons {
    display: flex;
  }

  .search-row {
    width: 100%;
    min-width: 0;
  }
}

@media (max-width: 640px) {
  .date-jump,
  .id-jump {
    display: none;
  }
}
</style>
