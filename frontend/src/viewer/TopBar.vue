<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from 'vue';
import SearchBox from './SearchBox.vue';
import LocaleSwitcher from '../components/LocaleSwitcher.vue';
import ThemeSwitcher from '../components/ThemeSwitcher.vue';
import BubbleStylePopover from '../components/BubbleStylePopover.vue';
import ActionIcon from '../components/ActionIcon.vue';
import type { SearchFilterOptions, SearchResult } from '../types';

const CalendarDate = defineAsyncComponent(() => import('../components/CalendarDate.vue'));

const props = defineProps<{
  title: string;
  meta: string;
  accountId: string | null;
  groupId: string | null;
  avatarUrl?: string | null;
  aiOpen: boolean;
  live?: boolean;
  isDm?: boolean;
  unreadCount?: number;
  markReadBusy?: boolean;
  searchFilters?: SearchFilterOptions;
}>();

const avatarFailed = ref<boolean>(false);
watch(
  () => props.avatarUrl,
  () => {
    avatarFailed.value = false;
  },
);

const emit = defineEmits<{
  (e: 'navigate', result: SearchResult, snapshot: { query: string; filters: SearchFilterOptions }): void;
  (e: 'query-change', q: string): void;
  (e: 'query-clear'): void;
  (e: 'query-submit', q: string, filters: SearchFilterOptions): void;
  (e: 'update:search-filters', filters: SearchFilterOptions): void;
  (e: 'jump-to-date', date: string): void;
  (e: 'jump-to-message-id', messageId: string): void;
  (e: 'toggle-nav', panel: 'accounts' | 'groups'): void;
  (e: 'toggle-ai'): void;
  (e: 'open-palette'): void;
  (e: 'refresh-dm'): void;
  (e: 'mark-all-read'): void;
}>();

const exportGroupHref = computed<string>(() => {
  if (!props.accountId || !props.groupId) return '/admin/export';
  const params = new URLSearchParams({ accountId: props.accountId, groupId: props.groupId });
  return `/admin/export?${params}`;
});

const searchBoxRef = ref<InstanceType<typeof SearchBox> | null>(null);
const locateWrapRef = ref<HTMLElement | null>(null);
const locating = ref<boolean>(false);
const jumpDate = ref<string>('');
const jumpMessageId = ref<string>('');
const appVersion: string = __APP_VERSION__;

function toggleLocating(): void {
  if (!props.accountId || !props.groupId) return;
  const next: boolean = !locating.value;
  if (next) {
    jumpDate.value = '';
    jumpMessageId.value = '';
  }
  locating.value = next;
}

function onLocateOutsideClick(event: PointerEvent): void {
  const target = event.target as Node | null;
  if (!target || locateWrapRef.value?.contains(target)) return;
  locating.value = false;
}

function onLocateEscape(event: KeyboardEvent): void {
  if (event.key === 'Escape') locating.value = false;
}

watch(locating, (isOpen) => {
  if (isOpen) {
    window.addEventListener('pointerdown', onLocateOutsideClick, true);
    window.addEventListener('keydown', onLocateEscape);
  } else {
    window.removeEventListener('pointerdown', onLocateOutsideClick, true);
    window.removeEventListener('keydown', onLocateEscape);
  }
});

onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', onLocateOutsideClick, true);
  window.removeEventListener('keydown', onLocateEscape);
});

watch(
  () => [props.accountId, props.groupId, props.isDm],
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

function setSearchQuery(q: string, submit = false, filters?: Partial<SearchFilterOptions>): void {
  searchBoxRef.value?.setQuery(q, submit, filters);
}

function onJump(date: unknown): void {
  if (!locating.value || typeof date !== 'string' || !date || !props.accountId || !props.groupId) return;
  locating.value = false;
  emit('jump-to-date', date);
}

function onJumpToMessageId(): void {
  const trimmed: string = jumpMessageId.value.trim();
  if (!trimmed || !props.accountId || !props.groupId) return;
  locating.value = false;
  emit('jump-to-message-id', trimmed);
}

defineExpose({ focusSearch, clearSearch, setSearchQuery });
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
          :title="$t('viewer.conversations')"
          :aria-label="$t('viewer.conversations')"
          @click="emit('toggle-nav', 'groups')"
        >
          ▤
        </button>
      </div>
      <div class="topbar-heading">
        <nav class="page-nav">
          <a href="/" class="nav-link active">{{ $t('common.messages') }}</a>
          <a href="/admin" class="nav-link">{{ $t('common.admin') }}</a>
          <span class="app-version">v{{ appVersion }}</span>
        </nav>
        <div class="title-line">
          <img
            v-if="avatarUrl && !avatarFailed"
            class="topbar-avatar"
            :class="{ dm: isDm }"
            :src="avatarUrl"
            alt=""
            @error="avatarFailed = true"
          />
          <span v-if="isDm" class="mode-badge dm">@ DM</span>
          <h1>{{ title }}</h1>
        </div>
        <p class="meta">
          <span
            v-if="!isDm && live !== undefined && accountId"
            class="live-indicator"
            :class="{ connected: live }"
            :title="$t(live ? 'viewer.liveConnected' : 'viewer.liveReconnecting')"
            :aria-label="$t(live ? 'viewer.liveConnected' : 'viewer.liveReconnecting')"
          />
          <span class="meta-text">{{ meta }}</span>
        </p>
      </div>
    </div>

    <div class="search-row">
      <button
        type="button"
        class="toolbar-btn cmdk-btn"
        :title="$t('viewer.commandPaletteTitle')"
        @click="emit('open-palette')"
      >
        <span>⌘K</span>
      </button>
      <button
        v-if="isDm && accountId"
        type="button"
        class="toolbar-btn"
        :title="$t('viewer.refreshDms')"
        :aria-label="$t('viewer.refreshDms')"
        @click="emit('refresh-dm')"
      >
        ↻
      </button>
      <button
        v-if="!isDm && accountId && groupId && (unreadCount ?? 0) > 0"
        type="button"
        class="toolbar-btn mark-read-btn"
        :disabled="markReadBusy"
        :title="$t('viewer.markGroupReadTitle')"
        @click="emit('mark-all-read')"
      >
        <ActionIcon name="mark-read" :size="14" />
        <span>{{ $t('viewer.markGroupRead') }}</span>
      </button>
      <div v-if="!isDm" ref="locateWrapRef" class="locate-popover-wrap">
        <button
          type="button"
          class="toolbar-btn"
          :disabled="!accountId || !groupId"
          :aria-expanded="locating"
          @click="toggleLocating"
        >
          {{ $t('viewer.locateMessage') }}
        </button>
        <div v-if="locating" class="locate-popover" @keydown.esc="locating = false">
          <div class="location-controls">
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
              <button type="submit" class="toolbar-btn primary" :disabled="!jumpMessageId.trim()">
                {{ $t('viewer.jump') }}
              </button>
            </form>
          </div>
        </div>
      </div>
      <a
        v-if="!isDm && accountId && groupId"
        :href="exportGroupHref"
        class="toolbar-btn export-link-btn"
        :title="$t('viewer.exportGroupTitle')"
      >
        {{ $t('viewer.exportGroupShort') }}
      </a>
      <SearchBox
        v-if="!isDm"
        ref="searchBoxRef"
        :account-id="accountId"
        :group-id="groupId"
        :filters="searchFilters"
        @update:filters="emit('update:search-filters', $event)"
        @navigate="(r, snap) => emit('navigate', r, snap)"
        @query-change="emit('query-change', $event)"
        @query-clear="emit('query-clear')"
        @query-submit="(q, f) => emit('query-submit', q, f)"
      />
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
      <ThemeSwitcher compact />
      <BubbleStylePopover />
      <LocaleSwitcher />
    </div>
  </header>
</template>

<style scoped>
.topbar {
  position: relative;
  z-index: 30;
  display: flex;
  flex-wrap: wrap;
  min-width: 0;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 18px;
  border-bottom: 1px solid var(--color-line);
  background: var(--color-panel);
}

.topbar-left {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  flex: 1 1 auto;
}

.topbar-heading {
  min-width: 0;
}

.title-line {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.topbar-avatar {
  width: 24px;
  height: 24px;
  border-radius: 7px;
  object-fit: cover;
  flex-shrink: 0;
  background: var(--color-surface-subtle);
}

.topbar-avatar.dm {
  border-radius: 50%;
}

.title-line h1 {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.page-nav {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-bottom: 2px;
}

.nav-link {
  border-radius: 5px;
  padding: 1px 7px;
  color: var(--color-muted);
  text-decoration: none;
  font-size: 11px;
  font-weight: 500;
  transition:
    background 120ms ease,
    color 120ms ease;
}

.nav-link:hover:not(.active) {
  background: var(--color-wash);
  color: var(--color-ink);
}

.nav-link.active {
  background: var(--color-surface-subtle);
  color: var(--color-ink);
  font-weight: 600;
}

.mode-badge {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-family: var(--font-family-mono);
  font-size: 10px;
  font-weight: 700;
}

.nav-buttons {
  display: none;
  gap: 6px;
}

.mobile-nav-btn {
  width: 32px;
  height: 32px;
  flex-shrink: 0;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 14px;
  line-height: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.toolbar-btn,
.ai-toggle-btn {
  flex-shrink: 0;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition:
    background 140ms ease,
    border-color 140ms ease,
    color 140ms ease;
}

.toolbar-btn:hover:not(:disabled),
.ai-toggle-btn:hover {
  background: var(--color-wash);
  border-color: color-mix(in srgb, var(--color-muted) 45%, transparent);
}

.toolbar-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.toolbar-btn.primary {
  background: var(--color-accent);
  border-color: var(--color-accent);
  color: var(--color-accent-ink);
}

.mark-read-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--color-accent);
  border-color: color-mix(in srgb, var(--color-accent) 32%, var(--color-line));
  background: var(--color-accent-soft);
}

.mark-read-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--color-accent) 16%, var(--color-surface));
  border-color: var(--color-accent);
}

.cmdk-btn {
  font-family: var(--font-family-mono);
  font-size: 11px;
  color: var(--color-muted);
}

.export-link-btn {
  display: inline-flex;
  align-items: center;
  text-decoration: none;
}

.ai-toggle-btn {
  color: var(--color-muted);
  font-weight: 700;
  letter-spacing: 0.04em;
}

.ai-toggle-btn.active {
  background: var(--color-accent);
  border-color: var(--color-accent);
  color: var(--color-accent-ink);
}

.app-version {
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10px;
  white-space: nowrap;
}

.meta {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--color-muted);
  font-size: 11.5px;
  min-width: 0;
}

.meta-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.live-indicator {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--color-warn);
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
  gap: 6px;
  min-width: 0;
}

.locate-popover-wrap {
  position: relative;
}

.locate-popover {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 60;
  padding: 12px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
  box-shadow: var(--shadow-float);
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
  background: var(--color-surface);
  color: var(--color-ink);
  padding: 4px 8px;
}

@media (max-width: 960px) {
  .topbar {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
    padding: 10px 12px;
    padding-top: calc(10px + env(safe-area-inset-top));
  }

  .nav-buttons {
    display: flex;
  }

  .search-row {
    width: 100%;
  }
}
</style>
