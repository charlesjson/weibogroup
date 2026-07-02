<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { fetchJson } from '../utils/api';
import type { Account, Group } from '../types';

const props = defineProps<{
  accounts: Account[];
  groupsByAccount: Map<string, Group[]>;
}>();

interface WordEntry { text: string; count: number }

const fromDate = ref('');
const toDate = ref('');
const filterAccountId = ref('');
const filterGroupId = ref('');
const wordLimit = ref(100);
const words = ref<WordEntry[]>([]);
const loading = ref(false);
const errorMsg = ref('');

const filteredGroups = computed(() =>
  filterAccountId.value ? (props.groupsByAccount.get(filterAccountId.value) ?? []) : [],
);

watch(() => filterAccountId.value, () => { filterGroupId.value = ''; });

// 快速日期
function setToday() {
  const d = new Date();
  fromDate.value = d.toISOString().slice(0, 10);
  toDate.value = d.toISOString().slice(0, 10);
}
function setWeek() {
  const d = new Date();
  toDate.value = d.toISOString().slice(0, 10);
  d.setDate(d.getDate() - 6);
  fromDate.value = d.toISOString().slice(0, 10);
}

const maxCount = computed(() => words.value[0]?.count ?? 1);
function fontSize(count: number) {
  const min = 12, max = 72;
  return Math.round(min + (count / maxCount.value) * (max - min));
}
function opacity(count: number) {
  return (0.4 + (count / maxCount.value) * 0.6).toFixed(2);
}

const wordStyle = computed(() => (word: WordEntry) => ({
  fontSize: fontSize(word.count) + 'px',
  opacity: opacity(word.count),
}));

async function load() {
  errorMsg.value = '';
  loading.value = true;
  try {
    const params = new URLSearchParams();
    if (filterAccountId.value) params.set('accountId', filterAccountId.value);
    if (filterGroupId.value) params.set('groupId', filterGroupId.value);
    if (fromDate.value) params.set('from', fromDate.value);
    if (toDate.value) params.set('to', toDate.value);
    params.set('limit', String(wordLimit.value));
    const data = await fetchJson<{ words: WordEntry[] }>('/api/admin/stats/wordcloud?' + params);
    words.value = data.words ?? [];
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="wordcloud-view">
    <div class="controls">
      <select v-model="filterAccountId">
        <option value="">{{ $t('admin.ui.allAccounts') }}</option>
        <option v-for="a in accounts" :key="a.accountId" :value="a.accountId">{{ a.screenName || a.label || a.accountId }}</option>
      </select>
      <select v-model="filterGroupId" :disabled="!filterAccountId">
        <option value="">{{ $t('admin.ui.allGroups') }}</option>
        <option v-for="g in filteredGroups" :key="g.groupId" :value="g.groupId">{{ g.name }}</option>
      </select>
      <input type="date" v-model="fromDate" />
      <span class="sep">→</span>
      <input type="date" v-model="toDate" />
      <button class="btn-sm" @click="setToday">{{ $t('admin.ui.today') }}</button>
      <button class="btn-sm" @click="setWeek">{{ $t('admin.ui.last7Days') }}</button>
      <button class="btn-primary" @click="load" :disabled="loading">{{ loading ? $t('admin.ui.analyze') : $t('admin.ui.generateWordCloud') }}</button>
    </div>

    <div v-if="errorMsg" class="error">{{ errorMsg }}</div>

    <div v-if="words.length > 0" class="wordcloud">
      <span
        v-for="w in words" :key="w.text"
        :style="wordStyle(w)"
        class="word"
        :title="$t('admin.ui.wordCount', { word: w.text, count: w.count })"
      >{{ w.text }}</span>
    </div>
    <div v-else-if="!loading" class="empty">{{ $t('admin.ui.wordCloudEmpty') }}</div>
  </div>
</template>

<style scoped>
.wordcloud-view { padding: 16px; }
.controls {
  display: flex; gap: 8px; align-items: center; flex-wrap: wrap;
  margin-bottom: 20px;
}
.controls select, .controls input { padding: 4px 8px; border: 1px solid var(--color-line); border-radius: 4px; font-size: 13px; }
.controls .sep { color: var(--color-muted); }
.btn-sm {
  padding: 4px 10px; border: 1px solid var(--color-line); border-radius: 4px;
  background: var(--color-panel); cursor: pointer; font-size: 12px;
}
.btn-primary {
  padding: 4px 16px; border: none; border-radius: 4px;
  background: var(--color-ink); color: var(--color-panel); cursor: pointer; font-size: 13px;
}
.btn-primary:disabled { opacity: 0.5; }
.error { color: var(--color-danger); margin-bottom: 12px; }
.empty { color: var(--color-muted); padding: 40px 0; text-align: center; }
.wordcloud {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: center;
  gap: 6px 12px; padding: 24px 8px; line-height: 1.3;
  min-height: 100px;
}
.word {
  cursor: default; white-space: nowrap;
  transition: color 0.2s;
  color: var(--color-ink);
}
.word:hover { color: var(--color-accent); }
</style>
