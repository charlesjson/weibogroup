<script setup lang="ts">
import { ref } from 'vue';
import SearchBox from './SearchBox.vue';
import type { SearchResult } from '../types';

defineProps<{
  title: string;
  meta: string;
  accountId: string | null;
  groupId: string | null;
}>();

const emit = defineEmits<{
  (e: 'navigate', result: SearchResult, sourceQuery: string): void;
  (e: 'query-change', q: string): void;
}>();

const searchBoxRef = ref<InstanceType<typeof SearchBox> | null>(null);

function focusSearch(select = true): void {
  searchBoxRef.value?.focus(select);
}

defineExpose({ focusSearch });
</script>

<template>
  <header class="topbar">
    <div>
      <nav class="page-nav">
        <a href="/" class="nav-link active">消息</a>
        <a href="/admin" class="nav-link">管理</a>
      </nav>
      <h1>{{ title }}</h1>
      <p class="meta">{{ meta }}</p>
    </div>
    <div class="search-row">
      <SearchBox
        ref="searchBoxRef"
        :account-id="accountId"
        :group-id="groupId"
        @navigate="(r, sq) => emit('navigate', r, sq)"
        @query-change="emit('query-change', $event)"
      />
    </div>
  </header>
</template>

<style scoped>
.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--color-line);
  background: rgb(255 255 255 / 70%);
}

.page-nav {
  display: flex;
  gap: 3px;
  margin-bottom: 8px;
}

.nav-link {
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--color-muted);
  text-decoration: none;
  padding: 3px 11px;
  font-size: 12px;
  font-weight: 500;
  transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
}

.nav-link:hover:not(.active) {
  background: var(--color-wash);
  color: var(--color-ink);
}

.nav-link.active {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-weight: 600;
}

.meta {
  color: var(--color-muted);
  font-size: 12px;
}

.search-row {
  display: flex;
  gap: 8px;
  min-width: min(400px, 40vw);
}
</style>
