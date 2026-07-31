<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Account, Group } from '../types';

const props = defineProps<{
  accounts: Account[];
  groupsByAccount: Map<string, Group[]>;
}>();
const { t, locale } = useI18n({ useScope: 'global' });

const accountId = ref('');
const groupId = ref('');
const fromDate = ref('');
const toDate = ref('');
const format = ref<'csv' | 'xlsx' | 'json'>('xlsx');
const downloading = ref(false);
const feedback = ref('');
const feedbackIsError = ref(false);

const groups = computed(() =>
  accountId.value ? (props.groupsByAccount.get(accountId.value) ?? []) : [],
);

watch(() => accountId.value, () => { groupId.value = ''; });
watch([accountId, groupId, fromDate, toDate, format], () => {
  feedback.value = '';
  feedbackIsError.value = false;
});

const dateRangeInvalid = computed(() => Boolean(
  fromDate.value && toDate.value && toDate.value < fromDate.value,
));

function buildUrl() {
  const params = new URLSearchParams({ accountId: accountId.value, groupId: groupId.value, format: format.value });
  params.set('locale', String(locale.value));
  if (fromDate.value) params.set('from', fromDate.value);
  if (toDate.value) params.set('to', toDate.value);
  return `/api/admin/export?${params}`;
}

async function onDownload() {
  if (!accountId.value || !groupId.value) {
    feedback.value = t('admin.ui.exportRequired');
    feedbackIsError.value = true;
    return;
  }
  if (dateRangeInvalid.value) {
    feedback.value = t('admin.ui.dateRangeInvalid');
    feedbackIsError.value = true;
    return;
  }
  feedback.value = '';
  feedbackIsError.value = false;
  downloading.value = true;
  try {
    const res = await fetch(buildUrl());
    if (!res.ok) {
      feedback.value = t('admin.ui.downloadFailed', { status: res.status });
      feedbackIsError.value = true;
      return;
    }
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    const disp = res.headers.get('content-disposition') ?? '';
    const match = disp.match(/filename\*?=(?:UTF-8'')?([^;]+)/i);
    a.download = match ? decodeURIComponent(match[1].trim().replace(/^["']|["']$/g, '')) : `export.${format.value}`;
    a.click();
    URL.revokeObjectURL(a.href);
    feedback.value = t('admin.ui.exportSuccess');
  } catch {
    feedback.value = t('admin.ui.networkError');
    feedbackIsError.value = true;
  } finally {
    downloading.value = false;
  }
}
</script>

<template>
  <form class="export-panel admin-form admin-form-card" @submit.prevent="onDownload">
    <div class="panel-title">{{ $t('admin.ui.exportMessages') }}</div>

    <div class="form-grid admin-form-grid">
      <label class="admin-field">
        <span class="admin-field-label">{{ $t('admin.ui.accountSection') }}</span>
        <select v-model="accountId" class="form-select admin-control" required>
          <option value="" disabled>{{ $t('admin.ui.selectAccount') }}</option>
          <option v-for="a in accounts" :key="a.accountId" :value="a.accountId">
            {{ a.screenName ?? a.label ?? a.accountId }}
          </option>
        </select>
      </label>

      <label class="admin-field">
        <span class="admin-field-label">{{ $t('admin.ui.groupSection') }}</span>
        <select v-model="groupId" class="form-select admin-control" :disabled="!accountId" required>
          <option value="" disabled>{{ $t('admin.ui.selectGroup') }}</option>
          <option v-for="g in groups" :key="g.groupId" :value="g.groupId">
            {{ g.name }}
          </option>
        </select>
      </label>

      <label class="admin-field">
        <span class="admin-field-label">{{ $t('admin.ui.fromDate') }}</span>
        <input v-model="fromDate" type="date" class="form-input admin-control" :max="toDate || undefined" :aria-invalid="dateRangeInvalid" />
      </label>

      <label class="admin-field">
        <span class="admin-field-label">{{ $t('admin.ui.toDate') }}</span>
        <input v-model="toDate" type="date" class="form-input admin-control" :min="fromDate || undefined" :aria-invalid="dateRangeInvalid" />
      </label>

      <fieldset class="admin-fieldset format-field">
        <legend>{{ $t('admin.ui.format') }}</legend>
        <div class="format-switch admin-segmented">
          <button type="button" :class="{ active: format === 'xlsx' }" :aria-pressed="format === 'xlsx'" @click="format = 'xlsx'">Excel (.xlsx)</button>
          <button type="button" :class="{ active: format === 'csv' }" :aria-pressed="format === 'csv'" @click="format = 'csv'">CSV (.csv)</button>
          <button type="button" :class="{ active: format === 'json' }" :aria-pressed="format === 'json'" @click="format = 'json'">JSON (.json)</button>
        </div>
      </fieldset>
    </div>

    <p v-if="dateRangeInvalid" class="admin-feedback error" role="alert">{{ $t('admin.ui.dateRangeInvalid') }}</p>

    <div class="form-footer admin-form-actions">
      <button
        class="download-btn admin-btn"
        type="submit"
        :disabled="!accountId || !groupId || dateRangeInvalid || downloading"
      >
        {{ downloading ? $t('admin.ui.exporting') : $t('admin.ui.downloadFormat', { format: format.toUpperCase() }) }}
      </button>
      <span v-if="feedback" class="feedback admin-feedback" :class="{ error: feedbackIsError }" role="status" aria-live="polite">
        {{ feedback }}
      </span>
    </div>

    <div class="export-hint">
      {{ $t('admin.ui.exportHint') }}
    </div>
  </form>
</template>

<style scoped>
.export-panel {
  max-width: 760px;
}

.panel-title {
  font-weight: 700;
  font-size: 15px;
}

.form-grid {
  grid-template-columns: repeat(2, minmax(220px, 1fr));
}

.format-field { grid-column: 1 / -1; }

.format-switch {
  width: fit-content;
}

.format-switch button {
  min-width: 128px;
}

.form-footer {
  justify-content: flex-start;
}

.feedback {
  min-height: auto;
}

.feedback.error { color: var(--color-danger); }

.export-hint {
  padding-top: 14px;
  border-top: 1px solid var(--color-line);
  font-size: 12px;
  color: var(--color-muted);
  line-height: 1.5;
}

@media (max-width: 720px) {
  .form-grid { grid-template-columns: 1fr; }
  .format-field { grid-column: auto; }
  .format-switch { width: 100%; }
  .format-switch button { min-width: 0; }
}
</style>
