<script setup lang="ts">
import { computed, ref, onUnmounted, watch } from 'vue';
import { useSearch } from '../composables/useSearch';
import { formatTime } from '../utils/format';
import type { SearchResult } from '../types';
import { messageCategoryLabelKey } from '../utils/message-types';
import { highlightSenderParts, highlightTextParts, type HighlightTextPart } from '../utils/search-highlights';

const props = defineProps<{
  accountId: string | null;
  groupId: string | null;
}>();

const emit = defineEmits<{
  (e: 'navigate', result: SearchResult): void;
  (e: 'query-change', query: string): void;
  (e: 'query-submit', query: string): void;
}>();

const {
  query,
  results,
  dropdownVisible,
  searching,
  searchError,
  hideDropdown,
  scheduleSearch,
}: ReturnType<typeof useSearch> = useSearch();
const inputRef = ref<HTMLInputElement | null>(null);
const dropdownRef = ref<HTMLElement | null>(null);
const activeIndex = ref<number>(-1);

watch(
  () => [props.accountId, props.groupId],
  () => {
    activeIndex.value = -1;
    hideDropdown();
  },
);

watch(results, () => {
  activeIndex.value = -1;
});

function onInput(): void {
  activeIndex.value = -1;
  emit('query-change', query.value);
  if (!query.value.trim()) {
    hideDropdown();
    return;
  }
  scheduleSearch(props.accountId ?? '', props.groupId);
}

function onFocus(): void {
  if (query.value.trim() && props.accountId) scheduleSearch(props.accountId, props.groupId);
}

function moveActive(delta: number): void {
  const count: number = results.value.length;
  if (!dropdownVisible.value || !count) return;
  if (activeIndex.value < 0) {
    activeIndex.value = delta > 0 ? 0 : count - 1;
  } else {
    activeIndex.value = (activeIndex.value + delta + count) % count;
  }
  const el: HTMLElement | undefined =
    dropdownRef.value?.querySelectorAll<HTMLElement>('.search-result')[activeIndex.value];
  el?.scrollIntoView({ block: 'nearest' });
}

function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Escape') {
    activeIndex.value = -1;
    hideDropdown();
    inputRef.value?.blur();
    return;
  }
  if (dropdownVisible.value && results.value.length) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveActive(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveActive(-1);
      return;
    }
  }
  if (event.key === 'Enter' && query.value.trim()) {
    event.preventDefault();
    if (dropdownVisible.value && activeIndex.value >= 0 && results.value[activeIndex.value]) {
      onResultClick(results.value[activeIndex.value]);
      return;
    }
    activeIndex.value = -1;
    hideDropdown();
    emit('query-submit', query.value);
  }
}

function onResultClick(result: SearchResult): void {
  hideDropdown();
  // Switch back to the context-window view for the selected result. Keeping
  // a `from:` query active would request the first search page again and could
  // leave an older result outside the loaded window, so it would never focus.
  query.value = '';
  emit('query-change', '');
  emit('navigate', result);
}

interface RenderedSearchResult {
  result: SearchResult;
  senderParts: HighlightTextPart[];
  contentParts: HighlightTextPart[];
}

const renderedResults = computed<RenderedSearchResult[]>(() =>
  results.value.map((result) => ({
    result,
    senderParts:
      result.senderName || result.senderUid
        ? highlightSenderParts(result.senderName, result.senderUid, result.search?.highlights)
        : [],
    contentParts: result.content
      ? highlightTextParts(result.content, result.search?.highlights, 'content')
      : [],
  })),
);

function focus(select = true): void {
  inputRef.value?.focus();
  if (select) inputRef.value?.select();
}

defineExpose({
  clear: () => {
    query.value = '';
    hideDropdown();
  },
  focus,
});

function onDocClick(event: MouseEvent): void {
  const root: Element | null | undefined = inputRef.value?.closest('.search-box');
  if (!root?.contains(event.target as Node)) hideDropdown();
}

watch(dropdownVisible, (visible) => {
  if (visible) document.addEventListener('click', onDocClick);
  else document.removeEventListener('click', onDocClick);
});
onUnmounted(() => document.removeEventListener('click', onDocClick));
</script>

<template>
  <div class="search-box">
    <input
      ref="inputRef"
      v-model="query"
      type="search"
      :class="{ 'is-searching': searching }"
      :aria-busy="searching || undefined"
      :placeholder="$t('viewer.searchPlaceholder')"
      @input="onInput"
      @focus="onFocus"
      @keydown="onKeydown"
    />
    <span v-if="searching" class="search-spinner" :title="$t('viewer.searching')" aria-hidden="true" />
    <div v-if="dropdownVisible" ref="dropdownRef" class="search-dropdown">
      <div v-if="!results.length" role="status" class="search-status">
        {{ searchError || $t(groupId ? 'viewer.noGroupSearchResults' : 'viewer.noMatchingMessages') }}
      </div>
      <button
        v-for="(item, index) in renderedResults"
        :key="item.result.messageId"
        type="button"
        class="search-result"
        :class="{ active: index === activeIndex }"
        @mouseenter="activeIndex = index"
        @click="onResultClick(item.result)"
      >
        <div class="search-result-meta">
          <template v-if="item.senderParts.length">
            <template v-for="(part, i) in item.senderParts" :key="i">
              <mark v-if="part.highlighted" class="search-term-highlight">{{ part.text }}</mark>
              <template v-else>{{ part.text }}</template>
            </template>
          </template>
          <template v-else>{{ $t('common.unknownSender') }}</template>
          · {{ item.result.groupName ?? '' }} · {{ formatTime(item.result.messageTime) }}
        </div>
        <div class="search-result-content">
          <template v-if="item.contentParts.length">
            <template v-for="(part, i) in item.contentParts" :key="i">
              <mark v-if="part.highlighted" class="search-term-highlight">{{ part.text }}</mark>
              <template v-else>{{ part.text }}</template>
            </template>
          </template>
          <template v-else>{{ item.result.content || $t(messageCategoryLabelKey(item.result)) }}</template>
        </div>
      </button>
    </div>
  </div>
</template>

<style scoped>
.search-box {
  position: relative;
  flex: 1;
}

input {
  width: 100%;
  min-width: 0;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-ink);
  padding: 7px 10px;
  outline: none;
  transition:
    border-color 140ms ease,
    box-shadow 140ms ease;
}

input:focus {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-accent) 12%, transparent);
}

.search-dropdown {
  position: absolute;
  top: calc(100% + 5px);
  left: 0;
  right: 0;
  z-index: 20;
  display: grid;
  gap: 1px;
  padding: 4px;
  max-height: 400px;
  overflow-y: auto;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
  box-shadow: var(--shadow-card);
}

.search-result {
  display: grid;
  gap: 3px;
  width: 100%;
  padding: 8px 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  text-align: left;
  cursor: pointer;
  transition: background 140ms ease;
}

input.is-searching {
  padding-right: 28px;
}

.search-spinner {
  position: absolute;
  top: 50%;
  right: 9px;
  width: 13px;
  height: 13px;
  margin-top: -6.5px;
  border: 2px solid color-mix(in srgb, var(--color-line) 85%, transparent);
  border-top-color: var(--color-accent);
  border-radius: 50%;
  pointer-events: none;
  animation: search-spin 0.7s linear infinite;
}

@keyframes search-spin {
  to {
    transform: rotate(360deg);
  }
}

.search-result:hover,
.search-result.active {
  background: var(--color-accent-soft);
}

.search-result-meta {
  color: var(--color-muted);
  font-size: 11px;
}

.search-status {
  padding: 8px 10px;
  color: var(--color-muted);
}

.search-result-content {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}

.search-term-highlight {
  border-radius: 3px;
  background: color-mix(in srgb, var(--color-accent) 30%, transparent);
  color: inherit;
  padding: 0 1px;
}
</style>
