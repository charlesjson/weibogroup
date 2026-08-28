<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue';
import { useSearch } from '../composables/useSearch';
import { formatTime } from '../utils/format';
import type { SearchResult } from '../types';
import { messageCategoryLabelKey } from '../utils/message-types';
import { highlightTextParts } from '../utils/search-highlights';

const props = defineProps<{
  accountId: string | null;
  groupId: string | null;
}>();

const emit = defineEmits<{
  (e: 'navigate', result: SearchResult, sourceQuery: string): void;
  (e: 'query-change', query: string): void;
}>();

const { query, results, dropdownVisible, hideDropdown, scheduleSearch } = useSearch();
const inputRef = ref<HTMLInputElement | null>(null);

function onInput(): void {
  emit('query-change', query.value);
  if (!query.value.trim()) { hideDropdown(); return; }
  scheduleSearch(props.accountId ?? '', props.groupId);
}

function onFocus(): void {
  if (query.value.trim() && props.accountId) scheduleSearch(props.accountId, props.groupId);
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') { hideDropdown(); inputRef.value?.blur(); return; }
  if (event.key === 'Enter' && query.value.trim()) {
    event.preventDefault();
    emit('query-change', query.value);
    hideDropdown();
  }
}

function onResultClick(result: SearchResult): void {
  hideDropdown();
  const sourceQuery = query.value;
  const isFromSearch = sourceQuery.trim().toLowerCase().startsWith('from:');
  if (!isFromSearch) {
    query.value = '';
    emit('query-change', '');
  }
  emit('navigate', result, sourceQuery);
}

function resultSenderParts(result: SearchResult) {
  const field = result.senderName ? 'senderName' : 'senderUid';
  return highlightTextParts(result.senderName || result.senderUid, result.search?.highlights, field);
}

function resultContentParts(result: SearchResult) {
  return highlightTextParts(result.content, result.search?.highlights, 'content');
}

function focus(select = true): void {
  inputRef.value?.focus();
  if (select) inputRef.value?.select();
}

defineExpose({
  clear: () => { query.value = ''; hideDropdown(); },
  focus,
});

function onDocClick(event: MouseEvent): void {
  const root = inputRef.value?.closest('.search-box');
  if (!root?.contains(event.target as Node)) hideDropdown();
}

onMounted(() => document.addEventListener('click', onDocClick));
onUnmounted(() => document.removeEventListener('click', onDocClick));
</script>

<template>
  <div class="search-box">
    <input
      ref="inputRef"
      v-model="query"
      type="search"
      :placeholder="$t('viewer.searchPlaceholder')"
      @input="onInput"
      @focus="onFocus"
      @keydown="onKeydown"
    />
    <div v-if="dropdownVisible" class="search-dropdown">
      <button
        v-for="result in results"
        :key="result.messageId"
        type="button"
        class="search-result"
        @click="onResultClick(result)"
      >
        <div class="search-result-meta">
          <template v-if="resultSenderParts(result).length">
            <template v-for="(part, i) in resultSenderParts(result)" :key="i">
              <mark v-if="part.highlighted" class="search-term-highlight">{{ part.text }}</mark>
              <template v-else>{{ part.text }}</template>
            </template>
          </template>
          <template v-else>{{ $t('common.unknownSender') }}</template>
          · {{ result.groupName ?? '' }} · {{ formatTime(result.messageTime) }}
        </div>
        <div class="search-result-content">
          <template v-if="result.content && resultContentParts(result).length">
            <template v-for="(part, i) in resultContentParts(result)" :key="i">
              <mark v-if="part.highlighted" class="search-term-highlight">{{ part.text }}</mark>
              <template v-else>{{ part.text }}</template>
            </template>
          </template>
          <template v-else>{{ result.content || $t(messageCategoryLabelKey(result)) }}</template>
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
  transition: border-color 140ms ease, box-shadow 140ms ease;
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

.search-result:hover {
  background: var(--color-accent-soft);
}

.search-result-meta {
  color: var(--color-muted);
  font-size: 11px;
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
