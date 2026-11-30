<script setup lang="ts">
import { ref, watch } from 'vue';
import Popover from 'ant-design-vue/es/popover';
import Button from 'ant-design-vue/es/button';
import CalendarDate from '../components/CalendarDate.vue';
import SearchBox from './SearchBox.vue';
import LocaleSwitcher from '../components/LocaleSwitcher.vue';
import type { SearchResult } from '../types';

const props = defineProps<{
  title: string;
  meta: string;
  accountId: string | null;
  groupId: string | null;
  aiOpen: boolean;
  live?: boolean;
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
const locating = ref<boolean>(false);
const jumpDate = ref<string>('');
const jumpMessageId = ref<string>('');
const appVersion: string = __APP_VERSION__;

watch(
  () => [props.accountId, props.groupId],
  () => {
    jumpDate.value = '';
    jumpMessageId.value = '';
    locating.value = false;
  },
);

function focusSearch(select = true): void {
  searchBoxRef.value?.focus(select);
}

function clearSearch(): void {
  searchBoxRef.value?.clear();
}

function onJump(date: string): void {
  if (!date || !props.accountId || !props.groupId) return;
  locating.value = false;
  emit('jump-to-date', date);
}

function onJumpToMessageId(): void {
  const trimmed: string = jumpMessageId.value.trim();
  if (!trimmed || !props.accountId || !props.groupId) return;
  locating.value = false;
  emit('jump-to-message-id', trimmed);
}

defineExpose({ focusSearch, clearSearch });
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
        <p class="meta">
          <span
            v-if="live !== undefined && accountId"
            class="live-indicator"
            :class="{ connected: live }"
            :title="$t(live ? 'viewer.liveConnected' : 'viewer.liveReconnecting')"
            :aria-label="$t(live ? 'viewer.liveConnected' : 'viewer.liveReconnecting')"
          />
          <span>{{ meta }}</span>
        </p>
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
      <Popover
        v-model:open="locating"
        trigger="click"
        placement="bottomLeft"
        @open-change="
          (open) => {
            if (open) {
              jumpDate = '';
              jumpMessageId = '';
            }
          }
        "
      >
        <template #content>
          <div class="location-controls" @keydown.esc="locating = false">
            <CalendarDate
              v-model="jumpDate"
              :label="$t('viewer.jumpToDate')"
              :allow-clear="false"
              :disabled="!accountId || !groupId"
              :get-popup-container="(node: HTMLElement) => node.parentElement!"
              @change="onJump"
            />
            <form class="id-jump" @submit.prevent="onJumpToMessageId">
              <input
                v-model="jumpMessageId"
                class="id-input"
                inputmode="numeric"
                :aria-label="$t('viewer.jumpToMessageId')"
                :placeholder="$t('viewer.messageIdPlaceholder')"
              />
              <Button html-type="submit" :disabled="!jumpMessageId.trim()">{{ $t('viewer.jump') }}</Button>
            </form>
          </div>
        </template>
        <Button :disabled="!accountId || !groupId" :aria-expanded="locating">{{
          $t('viewer.locateMessage')
        }}</Button>
      </Popover>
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
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10.5px;
  margin-top: 2px;
}

.live-indicator {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--color-warn, #c48828);
  transition: background 200ms ease;
}

.live-indicator.connected {
  background: var(--color-ok);
}

.search-row {
  display: flex;
  flex-wrap: wrap;
  max-width: 100%;
  align-items: center;
  gap: 8px;
  min-width: min(400px, 40vw);
}

.location-controls {
  display: grid;
  gap: 10px;
}
.id-jump {
  display: flex;
  gap: 6px;
}
.id-input {
  width: 120px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  padding: 4px 8px;
}

@media (max-width: 960px) {
  .topbar {
    flex-direction: column;
    align-items: stretch;
    gap: 10px;
    padding: 10px 12px;
    padding-top: calc(10px + env(safe-area-inset-top));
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
</style>
