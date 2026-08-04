<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  listAdminAiAnalysisJobs,
  type AiAnalysisJobKind,
  type AiAnalysisJobLogRow,
  type AiAnalysisJobStatus,
} from '../api/ai';
import { localizedError } from '../utils/api';
import { formatNumber, formatTime } from '../utils/format';

const jobs = ref<AiAnalysisJobLogRow[]>([]);
const total = ref(0);
const loading = ref(false);
const errorMsg = ref('');
const kind = ref<AiAnalysisJobKind | ''>('');
const status = ref<AiAnalysisJobStatus | ''>('');
const page = ref(0);
const expandedId = ref<string | null>(null);
const PAGE_SIZE = 50;
const { t } = useI18n({ useScope: 'global' });

const hasActiveJobs = computed(() => jobs.value.some((job) => job.status === 'queued' || job.status === 'running'));
const totalPages = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)));

function statusLabel(value: AiAnalysisJobStatus): string {
  return t(`admin.ui.aiJobs.status${value[0].toUpperCase()}${value.slice(1)}`);
}

function kindLabel(value: AiAnalysisJobKind): string {
  return value === 'ask' ? t('admin.ui.aiJobs.kindAsk') : t('admin.ui.aiJobs.kindSummary');
}

function progressLabel(job: AiAnalysisJobLogRow): string {
  if (job.totalChunks > 0) return `${job.processedChunks} / ${job.totalChunks}`;
  if (job.status === 'succeeded' || job.status === 'failed') return '—';
  return t('admin.ui.aiJobs.waiting');
}

function rangeLabel(job: AiAnalysisJobLogRow): string {
  return job.fromDate === job.toDate ? job.fromDate : `${job.fromDate} → ${job.toDate}`;
}

function resultPreview(job: AiAnalysisJobLogRow): string {
  const value = job.error ?? job.content ?? '';
  const normalized = value.replace(/\s+/gu, ' ').trim();
  return normalized.length > 90 ? `${normalized.slice(0, 90)}…` : normalized || '—';
}

async function load(): Promise<void> {
  loading.value = true;
  errorMsg.value = '';
  try {
    const data = await listAdminAiAnalysisJobs({
      kind: kind.value || undefined,
      status: status.value || undefined,
      limit: PAGE_SIZE,
      offset: page.value * PAGE_SIZE,
    });
    jobs.value = data.jobs;
    total.value = data.total;
    if (expandedId.value && !jobs.value.some((job) => job.id === expandedId.value)) expandedId.value = null;
  } catch (error) {
    jobs.value = [];
    total.value = 0;
    errorMsg.value = localizedError(error, 'admin.ui.aiJobs.loadFailed');
  } finally {
    loading.value = false;
  }
}

function setFilter(target: 'kind' | 'status', value: string): void {
  if (target === 'kind') kind.value = value as AiAnalysisJobKind | '';
  else status.value = value as AiAnalysisJobStatus | '';
  page.value = 0;
}

function toggleExpanded(id: string): void {
  expandedId.value = expandedId.value === id ? null : id;
}

watch([kind, status], () => { page.value = 0; void load(); });

let pollTimer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  void load();
  pollTimer = setInterval(() => {
    if (hasActiveJobs.value && !loading.value) void load();
  }, 4000);
});
onUnmounted(() => { if (pollTimer) clearInterval(pollTimer); });
</script>

<template>
  <div class="ai-jobs-log">
    <header class="ai-jobs-heading">
      <div>
        <div class="section-kicker">{{ $t('admin.ui.aiJobs.kicker') }}</div>
        <h2>{{ $t('admin.ui.aiJobs.title') }}</h2>
        <p>{{ $t('admin.ui.aiJobs.description') }}</p>
      </div>
      <button type="button" class="admin-btn secondary" :disabled="loading" @click="load">{{ $t('admin.ui.refresh') }}</button>
    </header>

    <div class="ai-job-controls admin-form-card">
      <label class="admin-field">
        <span class="admin-field-label">{{ $t('admin.ui.aiJobs.kind') }}</span>
        <select :value="kind" class="admin-control" @change="setFilter('kind', ($event.target as HTMLSelectElement).value)">
          <option value="">{{ $t('admin.ui.aiJobs.allKinds') }}</option>
          <option value="ask">{{ $t('admin.ui.aiJobs.kindAsk') }}</option>
          <option value="summary">{{ $t('admin.ui.aiJobs.kindSummary') }}</option>
        </select>
      </label>
      <label class="admin-field">
        <span class="admin-field-label">{{ $t('admin.ui.status') }}</span>
        <select :value="status" class="admin-control" @change="setFilter('status', ($event.target as HTMLSelectElement).value)">
          <option value="">{{ $t('admin.ui.aiJobs.allStatuses') }}</option>
          <option value="queued">{{ $t('admin.ui.aiJobs.statusQueued') }}</option>
          <option value="running">{{ $t('admin.ui.aiJobs.statusRunning') }}</option>
          <option value="succeeded">{{ $t('admin.ui.aiJobs.statusSucceeded') }}</option>
          <option value="failed">{{ $t('admin.ui.aiJobs.statusFailed') }}</option>
        </select>
      </label>
      <span class="total-hint">{{ $t('admin.ui.totalItems', { count: formatNumber(total) }) }}</span>
    </div>

    <div class="ai-job-table-wrap">
      <div v-if="loading && !jobs.length" class="table-empty">{{ $t('common.loading') }}</div>
      <div v-else-if="errorMsg" class="table-empty table-error">{{ errorMsg }}</div>
      <div v-else-if="!jobs.length" class="table-empty">{{ $t('admin.ui.aiJobs.empty') }}</div>
      <table v-else class="ai-job-table">
        <thead>
          <tr>
            <th>{{ $t('admin.ui.aiJobs.createdTime') }}</th>
            <th>{{ $t('admin.ui.aiJobs.kind') }}</th>
            <th>{{ $t('admin.ui.aiJobs.status') }}</th>
            <th>{{ $t('admin.ui.aiJobs.question') }}</th>
            <th>{{ $t('admin.ui.aiJobs.range') }}</th>
            <th>{{ $t('admin.ui.aiJobs.progress') }}</th>
            <th>{{ $t('admin.ui.aiJobs.model') }}</th>
            <th>{{ $t('admin.ui.aiJobs.result') }}</th>
            <th>{{ $t('admin.ui.actions') }}</th>
          </tr>
        </thead>
        <tbody>
          <template v-for="job in jobs" :key="job.id">
            <tr :class="`row-${job.status}`">
              <td class="time-cell">{{ formatTime(job.createdAt) }}</td>
              <td>{{ kindLabel(job.kind) }}</td>
              <td><span class="status-badge" :class="`badge-${job.status}`">{{ statusLabel(job.status) }}</span></td>
              <td class="question-cell" :title="job.question ?? kindLabel(job.kind)">{{ job.question ?? $t('admin.ui.aiJobs.dailySummary') }}</td>
              <td class="range-cell">{{ rangeLabel(job) }}</td>
              <td class="progress-cell">{{ progressLabel(job) }}</td>
              <td class="model-cell">{{ job.model ?? '—' }}</td>
              <td class="result-cell" :title="resultPreview(job)">{{ resultPreview(job) }}</td>
              <td><button type="button" class="detail-btn" @click="toggleExpanded(job.id)">{{ expandedId === job.id ? $t('admin.ui.aiJobs.collapse') : $t('admin.ui.aiJobs.details') }}</button></td>
            </tr>
            <tr v-if="expandedId === job.id" class="detail-row">
              <td colspan="9">
                <dl class="job-detail-grid">
                  <div><dt>{{ $t('admin.ui.aiJobs.jobId') }}</dt><dd class="mono">{{ job.id }}</dd></div>
                  <div><dt>{{ $t('admin.ui.aiJobs.accountGroup') }}</dt><dd class="mono">{{ job.accountId }} / {{ job.groupId }}</dd></div>
                  <div><dt>{{ $t('admin.ui.aiJobs.messages') }}</dt><dd>{{ formatNumber(job.usedMessageCount) }} / {{ formatNumber(job.messageCount) }}</dd></div>
                  <div><dt>{{ $t('admin.ui.aiJobs.finishedTime') }}</dt><dd>{{ formatTime(job.finishedAt) }}</dd></div>
                </dl>
                <div v-if="job.question" class="job-detail-block"><strong>{{ $t('admin.ui.aiJobs.question') }}</strong><p>{{ job.question }}</p></div>
                <div v-if="job.content" class="job-detail-block"><strong>{{ $t('admin.ui.aiJobs.answer') }}</strong><pre>{{ job.content }}</pre></div>
                <div v-if="job.error" class="job-detail-block error-detail"><strong>{{ $t('admin.ui.error') }}</strong><pre>{{ job.errorCode ? `${job.errorCode}: ` : '' }}{{ job.error }}</pre></div>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>

    <div v-if="totalPages > 1" class="pagination">
      <button type="button" :disabled="page === 0" @click="page--; load()">{{ $t('admin.ui.previous') }}</button>
      <span>{{ page + 1 }} / {{ totalPages }}</span>
      <button type="button" :disabled="page >= totalPages - 1" @click="page++; load()">{{ $t('admin.ui.next') }}</button>
    </div>
  </div>
</template>

<style scoped>
.ai-jobs-log { display: grid; gap: 14px; min-width: 0; }
.ai-jobs-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.ai-jobs-heading h2 { margin: 2px 0 5px; font-size: 22px; }
.ai-jobs-heading p { margin: 0; color: var(--color-muted); font-size: 12px; }
.ai-job-controls { display: flex; align-items: end; gap: 12px; flex-wrap: wrap; }
.ai-job-controls .admin-field { min-width: 170px; }
.total-hint { align-self: center; color: var(--color-muted); font-size: 12px; white-space: nowrap; }
.ai-job-table-wrap { overflow-x: auto; border: 1px solid var(--color-line); border-radius: 10px; }
.table-empty { padding: 40px; text-align: center; color: var(--color-muted); font-size: 13px; }
.table-error, .error-detail { color: var(--color-danger); }
.ai-job-table { width: 100%; border-collapse: collapse; font-size: 12px; min-width: 1050px; }
.ai-job-table th { background: var(--color-wash); padding: 8px 10px; text-align: left; font-weight: 600; color: var(--color-muted); border-bottom: 1px solid var(--color-line); white-space: nowrap; }
.ai-job-table td { padding: 8px 10px; border-bottom: 1px solid var(--color-line); color: var(--color-ink); vertical-align: top; }
.ai-job-table tr:last-child td { border-bottom: none; }
.ai-job-table tr.row-running td { background: color-mix(in srgb, var(--color-accent) 10%, var(--color-panel)); }
.ai-job-table tr.row-failed td { background: color-mix(in srgb, var(--color-danger) 10%, var(--color-panel)); }
.ai-job-table tr.row-succeeded td { background: color-mix(in srgb, var(--color-ok) 6%, var(--color-panel)); }
.time-cell, .range-cell, .progress-cell, .model-cell { white-space: nowrap; color: var(--color-muted); }
.question-cell, .result-cell { max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.result-cell { max-width: 300px; }
.status-badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; white-space: nowrap; }
.badge-queued { background: var(--color-wash); color: var(--color-muted); }
.badge-running { background: color-mix(in srgb, var(--color-accent) 18%, var(--color-panel)); color: var(--color-accent); }
.badge-succeeded { background: var(--color-ok-soft); color: var(--color-ok); }
.badge-failed { background: color-mix(in srgb, var(--color-danger) 16%, var(--color-panel)); color: var(--color-danger); }
.detail-btn { border: 1px solid var(--color-line); border-radius: 6px; background: var(--color-panel); color: var(--color-ink); padding: 3px 9px; font-size: 11px; white-space: nowrap; }
.detail-row td { background: var(--color-surface); }
.job-detail-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin: 0 0 12px; }
.job-detail-grid div { display: grid; gap: 3px; }
.job-detail-grid dt { color: var(--color-muted); font-size: 10px; }
.job-detail-grid dd { margin: 0; }
.mono { font-family: var(--font-family-mono); font-size: 11px; overflow-wrap: anywhere; }
.job-detail-block { display: grid; gap: 4px; margin-top: 10px; }
.job-detail-block p { margin: 0; white-space: pre-wrap; }
.job-detail-block pre { margin: 0; padding: 10px; max-height: 320px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--color-panel); border: 1px solid var(--color-line); border-radius: 6px; font: inherit; line-height: 1.5; }
.pagination { display: flex; align-items: center; justify-content: center; gap: 12px; font-size: 13px; color: var(--color-muted); }
.pagination button { border: 1px solid var(--color-line); border-radius: 6px; background: var(--color-panel); padding: 4px 12px; font-size: 12px; }
.pagination button:disabled { opacity: .4; }
@media (max-width: 720px) { .ai-jobs-heading { display: grid; } .job-detail-grid { grid-template-columns: 1fr 1fr; } }
</style>
