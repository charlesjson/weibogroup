<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Account, Group } from '../types';

const props = defineProps<{
  accounts: Account[];
  groupsByAccount: Map<string, Group[]>;
}>();
const { t } = useI18n({ useScope: 'global' });

const accountId = ref('');
const groupId = ref('');
const fromDate = ref('');
const toDate = ref('');
const format = ref<'csv' | 'xlsx' | 'json'>('xlsx');
const downloading = ref(false);
const feedback = ref('');

const groups = computed(() =>
  accountId.value ? (props.groupsByAccount.get(accountId.value) ?? []) : [],
);

watch(() => accountId.value, () => { groupId.value = ''; });

function buildUrl() {
  const params = new URLSearchParams({ accountId: accountId.value, groupId: groupId.value, format: format.value });
  if (fromDate.value) params.set('from', fromDate.value);
  if (toDate.value) params.set('to', toDate.value);
  return `/api/admin/export?${params}`;
}

async function onDownload() {
  if (!accountId.value || !groupId.value) {
    feedback.value = t('admin.ui.exportRequired');
    return;
  }
  feedback.value = '';
  downloading.value = true;
  try {
    const res = await fetch(buildUrl());
    if (!res.ok) { feedback.value = t('admin.ui.downloadFailed', { status: res.status }); return; }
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
  } finally {
    downloading.value = false;
  }
}
</script>

<template>
  <div class="export-panel">
    <div class="panel-title">{{ $t('admin.ui.exportMessages') }}</div>

    <div class="form-grid">
      <label class="form-label">{{ $t('admin.ui.accountSection') }}</label>
      <select v-model="accountId" class="form-select">
        <option value="">{{ $t('admin.ui.selectAccount') }}</option>
        <option v-for="a in accounts" :key="a.accountId" :value="a.accountId">
          {{ a.screenName ?? a.label ?? a.accountId }}
        </option>
      </select>

      <label class="form-label">{{ $t('admin.ui.groupSection') }}</label>
      <select v-model="groupId" class="form-select" :disabled="!accountId">
        <option value="">{{ $t('admin.ui.selectGroup') }}</option>
        <option v-for="g in groups" :key="g.groupId" :value="g.groupId">
          {{ g.name }}
        </option>
      </select>

      <label class="form-label">{{ $t('admin.ui.fromDate') }}</label>
      <input v-model="fromDate" type="date" class="form-input" :placeholder="$t('admin.ui.unlimited')" />

      <label class="form-label">{{ $t('admin.ui.toDate') }}</label>
      <input v-model="toDate" type="date" class="form-input" :min="fromDate || undefined" :placeholder="$t('admin.ui.unlimited')" />

      <label class="form-label">{{ $t('admin.ui.format') }}</label>
      <div class="format-switch">
        <button :class="{ active: format === 'xlsx' }" @click="format = 'xlsx'">
          Excel (.xlsx)
        </button>
        <button :class="{ active: format === 'csv' }" @click="format = 'csv'">
          CSV (.csv)
        </button>
        <button :class="{ active: format === 'json' }" @click="format = 'json'">
          JSON (.json)
        </button>
      </div>
    </div>

    <div class="form-footer">
      <button
        class="download-btn"
        :disabled="!accountId || !groupId || downloading"
        @click="onDownload"
      >
        {{ downloading ? $t('admin.ui.exporting') : $t('admin.ui.downloadFormat', { format: format.toUpperCase() }) }}
      </button>
      <span v-if="feedback" class="feedback" :class="{ error: feedback === $t('admin.ui.networkError') || feedback.startsWith($t('admin.ui.downloadFailed', { status: '' }).replace('()', '')) }">
        {{ feedback }}
      </span>
    </div>

    <div class="export-hint">
      {{ $t('admin.ui.exportHint') }}
    </div>
  </div>
</template>

<style scoped>
.export-panel {
  display: grid;
  gap: 16px;
  max-width: 480px;
}

.panel-title {
  font-weight: 700;
  font-size: 15px;
}

.form-grid {
  display: grid;
  grid-template-columns: 80px 1fr;
  gap: 10px 12px;
  align-items: center;
}

.form-label {
  font-size: 13px;
  color: var(--color-muted);
  text-align: right;
}

.form-select,
.form-input {
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-panel);
  color: var(--color-ink);
  padding: 6px 10px;
  font-size: 13px;
  width: 100%;
}

.form-select:disabled { opacity: 0.5; }

.format-switch {
  display: flex;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  overflow: hidden;
  width: fit-content;
}

.format-switch button {
  border: none;
  border-right: 1px solid var(--color-line);
  background: transparent;
  color: var(--color-muted);
  padding: 5px 14px;
  font-size: 13px;
  font-weight: 500;
  transition: background 120ms, color 120ms;
}

.format-switch button:last-child { border-right: none; }
.format-switch button:hover:not(.active) { background: var(--color-wash); color: var(--color-ink); }
.format-switch button.active { background: var(--color-accent-soft); color: var(--color-accent); font-weight: 600; }

.form-footer {
  display: flex;
  align-items: center;
  gap: 12px;
  padding-left: 92px;
}

.download-btn {
  border: none;
  border-radius: 7px;
  background: var(--color-ink);
  color: var(--color-panel);
  padding: 8px 20px;
  font-size: 13px;
  font-weight: 500;
  transition: opacity 140ms;
}

.download-btn:hover:not(:disabled) { opacity: 0.85; }
.download-btn:disabled { opacity: 0.5; }

.feedback {
  font-size: 12px;
  color: var(--color-accent);
}

.feedback.error { color: var(--color-danger); }

.export-hint {
  font-size: 12px;
  color: var(--color-muted);
  line-height: 1.5;
}
</style>
