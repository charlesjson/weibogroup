<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import type { Account, Group } from '../types';

const props = defineProps<{
  accounts: Account[];
  groupsByAccount: Map<string, Group[]>;
}>();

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
    feedback.value = '请选择账号和群组';
    return;
  }
  feedback.value = '';
  downloading.value = true;
  try {
    const res = await fetch(buildUrl());
    if (!res.ok) { feedback.value = `下载失败 (${res.status})`; return; }
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    const disp = res.headers.get('content-disposition') ?? '';
    const match = disp.match(/filename\*?=(?:UTF-8'')?([^;]+)/i);
    a.download = match ? decodeURIComponent(match[1].trim().replace(/^["']|["']$/g, '')) : `export.${format.value}`;
    a.click();
    URL.revokeObjectURL(a.href);
    feedback.value = '导出成功';
  } catch {
    feedback.value = '网络错误，请重试';
  } finally {
    downloading.value = false;
  }
}
</script>

<template>
  <div class="export-panel">
    <div class="panel-title">导出消息</div>

    <div class="form-grid">
      <label class="form-label">账号</label>
      <select v-model="accountId" class="form-select">
        <option value="">请选择账号</option>
        <option v-for="a in accounts" :key="a.accountId" :value="a.accountId">
          {{ a.screenName ?? a.label ?? a.accountId }}
        </option>
      </select>

      <label class="form-label">群组</label>
      <select v-model="groupId" class="form-select" :disabled="!accountId">
        <option value="">请选择群组</option>
        <option v-for="g in groups" :key="g.groupId" :value="g.groupId">
          {{ g.name }}
        </option>
      </select>

      <label class="form-label">开始日期</label>
      <input v-model="fromDate" type="date" class="form-input" placeholder="不限" />

      <label class="form-label">结束日期</label>
      <input v-model="toDate" type="date" class="form-input" :min="fromDate || undefined" placeholder="不限" />

      <label class="form-label">格式</label>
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
        {{ downloading ? '导出中…' : `下载 ${format.toUpperCase()}` }}
      </button>
      <span v-if="feedback" class="feedback" :class="{ error: feedback.startsWith('下载失败') || feedback.startsWith('网络') }">
        {{ feedback }}
      </span>
    </div>

    <div class="export-hint">
      导出字段：消息ID、时间、发送者UID、发送者昵称、消息类型、内容。
      Excel 格式可直接用 Microsoft Excel / WPS 打开；CSV 为 UTF-8 编码。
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
  border-radius: 8px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  padding: 8px 20px;
  font-size: 13px;
  font-weight: 600;
  transition: background 140ms;
}

.download-btn:hover:not(:disabled) { background: var(--color-accent-h); }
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
