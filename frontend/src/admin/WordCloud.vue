<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useI18n } from 'vue-i18n';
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
const { t } = useI18n({ useScope: 'global' });

const filteredGroups = computed(() =>
  filterAccountId.value ? (props.groupsByAccount.get(filterAccountId.value) ?? []) : [],
);

watch(() => filterAccountId.value, () => { filterGroupId.value = ''; });

const dateRangeInvalid = computed(() => Boolean(
  fromDate.value && toDate.value && toDate.value < fromDate.value,
));
const wordLimitValid = computed(() => Number.isInteger(wordLimit.value) && wordLimit.value >= 1 && wordLimit.value <= 200);

function localDate(date: Date): string {
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 10);
}

// Quick date ranges use local calendar dates (not UTC dates) so "today" is
// still correct around midnight in the operator's timezone.
function setToday() {
  const d = new Date();
  fromDate.value = localDate(d);
  toDate.value = localDate(d);
}
function setWeek() {
  const d = new Date();
  toDate.value = localDate(d);
  d.setDate(d.getDate() - 6);
  fromDate.value = localDate(d);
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
  if (dateRangeInvalid.value) {
    errorMsg.value = t('admin.ui.dateRangeInvalid');
    return;
  }
  if (!wordLimitValid.value) return;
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
    <form class="controls admin-form admin-form-card" @submit.prevent="load">
      <div class="control-grid">
        <label class="admin-field">
          <span class="admin-field-label">{{ $t('admin.ui.accountSection') }}</span>
          <select v-model="filterAccountId" class="admin-control">
            <option value="">{{ $t('admin.ui.allAccounts') }}</option>
            <option v-for="a in accounts" :key="a.accountId" :value="a.accountId">{{ a.screenName || a.label || a.accountId }}</option>
          </select>
        </label>
        <label class="admin-field">
          <span class="admin-field-label">{{ $t('admin.ui.groupSection') }}</span>
          <select v-model="filterGroupId" class="admin-control" :disabled="!filterAccountId">
            <option value="">{{ $t('admin.ui.allGroups') }}</option>
            <option v-for="g in filteredGroups" :key="g.groupId" :value="g.groupId">{{ g.name }}</option>
          </select>
        </label>
        <label class="admin-field">
          <span class="admin-field-label">{{ $t('admin.ui.fromDate') }}</span>
          <input v-model="fromDate" class="admin-control" type="date" :max="toDate || undefined" :aria-invalid="dateRangeInvalid" />
        </label>
        <label class="admin-field">
          <span class="admin-field-label">{{ $t('admin.ui.toDate') }}</span>
          <input v-model="toDate" class="admin-control" type="date" :min="fromDate || undefined" :aria-invalid="dateRangeInvalid" />
        </label>
        <label class="admin-field word-limit">
          <span class="admin-field-label">{{ $t('admin.ui.wordLimit') }}</span>
          <input v-model.number="wordLimit" class="admin-control" type="number" min="1" max="200" step="1" required />
        </label>
      </div>

      <div class="control-actions">
        <fieldset class="admin-fieldset quick-ranges">
          <legend>{{ $t('admin.ui.quickRange') }}</legend>
          <div class="quick-buttons">
            <button type="button" class="admin-btn secondary" @click="setToday">{{ $t('admin.ui.today') }}</button>
            <button type="button" class="admin-btn secondary" @click="setWeek">{{ $t('admin.ui.last7Days') }}</button>
          </div>
        </fieldset>
        <button class="btn-primary admin-btn" type="submit" :disabled="loading || dateRangeInvalid || !wordLimitValid">
          {{ loading ? $t('admin.ui.analyze') : $t('admin.ui.generateWordCloud') }}
        </button>
      </div>

      <div v-if="dateRangeInvalid || errorMsg" class="error admin-feedback" role="alert" aria-live="polite">
        {{ dateRangeInvalid ? $t('admin.ui.dateRangeInvalid') : errorMsg }}
      </div>
    </form>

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
.wordcloud-view { display: grid; gap: 20px; }
.controls {
  gap: 14px;
}
.control-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(180px, 1fr)) repeat(2, minmax(150px, .75fr)) minmax(110px, .45fr);
  gap: 12px;
  align-items: end;
}
.control-actions {
  display: flex;
  align-items: end;
  justify-content: space-between;
  gap: 14px;
}
.quick-buttons { display: flex; gap: 8px; }
.quick-buttons .admin-btn { min-height: 36px; padding-block: 6px; }
.btn-primary { min-width: 160px; }
.error { min-height: auto; }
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

@media (max-width: 1180px) {
  .control-grid { grid-template-columns: repeat(2, minmax(180px, 1fr)); }
  .word-limit { max-width: none; }
}

@media (max-width: 720px) {
  .control-grid { grid-template-columns: 1fr; }
  .control-actions { align-items: stretch; flex-direction: column; }
  .quick-buttons { display: grid; grid-template-columns: 1fr 1fr; }
  .btn-primary { width: 100%; }
}
</style>
