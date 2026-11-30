<script setup lang="ts">
import { defineAsyncComponent } from 'vue';
import type { Account, Group } from '../types';
import type { StatisticsSection } from './navigation';

defineProps<{
  accounts: Account[];
  groupsByAccount: Map<string, Group[]>;
  section: StatisticsSection;
}>();
const emit = defineEmits<{ 'update:section': [section: StatisticsSection] }>();
const StatsChart: typeof import('./StatsChart.vue').default = defineAsyncComponent(
  () => import('./StatsChart.vue'),
);
const UserStats: typeof import('./UserStats.vue').default = defineAsyncComponent(
  () => import('./UserStats.vue'),
);
const KeywordStats: typeof import('./KeywordStats.vue').default = defineAsyncComponent(
  () => import('./KeywordStats.vue'),
);
const sections = [
  { id: 'messages', label: 'admin.ui.statistics.messages' },
  { id: 'users', label: 'admin.tabs.userstats' },
  { id: 'keywords', label: 'admin.tabs.keywords' },
] as const;
</script>

<template>
  <div class="statistics-view">
    <nav class="statistics-sections admin-segmented" :aria-label="$t('admin.tabs.stats')">
      <button
        v-for="item in sections"
        :key="item.id"
        type="button"
        :class="{ active: section === item.id }"
        :aria-pressed="section === item.id"
        @click="emit('update:section', item.id)"
      >
        {{ $t(item.label) }}
      </button>
    </nav>
    <StatsChart v-if="section === 'messages'" :accounts="accounts" :groups-by-account="groupsByAccount" />
    <UserStats v-else-if="section === 'users'" :accounts="accounts" :groups-by-account="groupsByAccount" />
    <KeywordStats v-else :accounts="accounts" :groups-by-account="groupsByAccount" />
  </div>
</template>

<style scoped>
.statistics-view {
  display: grid;
  gap: 16px;
}
.statistics-sections {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  justify-self: start;
}
.statistics-sections button {
  border: 1px solid var(--color-line);
  border-radius: 8px;
  padding: 9px 14px;
  background: var(--color-panel);
  color: var(--color-ink);
  font-size: 13px;
  cursor: pointer;
}
.statistics-sections button.active {
  background: var(--color-ink);
  color: var(--color-panel);
}
.statistics-sections button:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
</style>
