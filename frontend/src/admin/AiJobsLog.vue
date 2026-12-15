<script setup lang="ts">
import { useWebSocket } from '../composables/useWebSocket';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import {
  listAdminAiAnalysisJobs,
  getAiAnalysisJob,
  type AiAnalysisJobKind,
  type AiAnalysisJobLogRow,
  type AiAnalysisJobStatus,
  type AiAnalysisJob,
} from '../api/ai';
import { localizedError } from '../utils/api';
import { formatNumber, formatTime } from '../utils/format';
import {
  buildAnswerMarkdown,
  type AnswerExportDocument,
  type AnswerExportLabels,
} from '../utils/answer-export';
import { downloadBlob } from '../utils/download';
import { renderMessageReferencesMarkdown } from '../utils/message-links';
import { buildMessageUrl } from '../composables/useUrlState';
import AiAnswer from '../components/AiAnswer.vue';
import ThinkingTraceCard from '../viewer/ai/ThinkingTraceCard.vue';

const jobs = ref<AiAnalysisJobLogRow[]>([]);
const total = ref<number>(0);
const loading = ref<boolean>(false);
const errorMsg = ref<string>('');
const kind = ref<AiAnalysisJobKind | ''>('');
const status = ref<AiAnalysisJobStatus | ''>('');
const page = ref<number>(0);
const expandedId = ref<string | null>(null);
const exportingJobId = ref<string | null>(null);
const PAGE_SIZE = 50 satisfies number;
let loadRevision: number = 0;
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const hasActiveJobs = computed<boolean>(() =>
  jobs.value.some((job) => job.status === 'queued' || job.status === 'running'),
);
const totalPages = computed<number>(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)));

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
  return dateRangeValue(job.fromDate, job.toDate, ' → ');
}

function dateRangeValue(fromDate: string, toDate: string, separator: string): string {
  return fromDate === toDate ? fromDate : `${fromDate}${separator}${toDate}`;
}

function resultPreview(job: AiAnalysisJobLogRow): string {
  const value: string = job.error ?? job.content ?? '';
  const normalized: string = value.replace(/\s+/gu, ' ').trim();
  return normalized.length > 90 ? `${normalized.slice(0, 90)}…` : normalized || '—';
}

async function load(): Promise<void> {
  const revision: number = ++loadRevision;
  loading.value = true;
  errorMsg.value = '';
  try {
    const data: Awaited<ReturnType<typeof listAdminAiAnalysisJobs>> = await listAdminAiAnalysisJobs({
      kind: kind.value || undefined,
      status: status.value || undefined,
      limit: PAGE_SIZE,
      offset: page.value * PAGE_SIZE,
    });
    if (revision !== loadRevision) return;
    const expanded: (typeof jobs.value)[number] | undefined = jobs.value.find(
      (row) => row.id === expandedId.value,
    );
    if (expanded && !expanded.contentIsPreview && ['succeeded', 'failed'].includes(expanded.status)) {
      const replacement: AiAnalysisJobLogRow | undefined = data.jobs.find(
        (row) => row.id === expanded.id && row.status === expanded.status,
      );
      if (replacement) {
        replacement.content = expanded.content;
        replacement.reasoningContent = expanded.reasoningContent ?? replacement.reasoningContent;
        replacement.reasoningEffort = expanded.reasoningEffort ?? replacement.reasoningEffort;
        replacement.thinkingDurationMs = expanded.thinkingDurationMs ?? replacement.thinkingDurationMs;
        replacement.contentIsPreview = false;
      }
    }
    jobs.value = data.jobs;
    const currentExpanded: (typeof jobs.value)[number] | undefined = jobs.value.find(
      (row) => row.id === expandedId.value,
    );
    if (currentExpanded?.contentIsPreview) await ensureFullContent(currentExpanded);
    if (revision !== loadRevision) return;
    total.value = data.total;
    if (expandedId.value && !jobs.value.some((job) => job.id === expandedId.value)) expandedId.value = null;
  } catch (error: unknown) {
    if (revision !== loadRevision) return;
    jobs.value = [];
    total.value = 0;
    errorMsg.value = localizedError(error, 'admin.ui.aiJobs.loadFailed');
  } finally {
    if (revision === loadRevision) loading.value = false;
  }
}

function setFilter(target: 'kind' | 'status', value: string): void {
  if (target === 'kind') kind.value = value as AiAnalysisJobKind | '';
  else status.value = value as AiAnalysisJobStatus | '';
  page.value = 0;
}

let expansionRevision: number = 0;
const detailRequests = new Map<string, ReturnType<typeof getAiAnalysisJob>>();
async function ensureFullContent(job: AiAnalysisJobLogRow): Promise<void> {
  if (!job.contentIsPreview) return;
  let pending: ReturnType<typeof detailRequests.get> = detailRequests.get(job.id);
  if (!pending) {
    pending = getAiAnalysisJob(job.id).finally(() => {
      detailRequests.delete(job.id);
    });
    detailRequests.set(job.id, pending);
  }
  const detail: AiAnalysisJob = await pending;
  job.content = detail.content;
  job.reasoningContent = detail.reasoningContent ?? job.reasoningContent;
  job.reasoningEffort = detail.reasoningEffort ?? job.reasoningEffort;
  job.thinkingDurationMs = detail.thinkingDurationMs ?? job.thinkingDurationMs;
  job.contentIsPreview = false;
  const current: (typeof jobs.value)[number] | undefined = jobs.value.find((row) => row.id === job.id);
  if (current) {
    current.content = detail.content;
    current.reasoningContent = detail.reasoningContent ?? current.reasoningContent;
    current.reasoningEffort = detail.reasoningEffort ?? current.reasoningEffort;
    current.thinkingDurationMs = detail.thinkingDurationMs ?? current.thinkingDurationMs;
    current.contentIsPreview = false;
  }
}
async function toggleExpanded(id: string): Promise<void> {
  const revision: number = ++expansionRevision;
  if (expandedId.value === id) {
    expandedId.value = null;
    return;
  }
  const job: (typeof jobs.value)[number] | undefined = jobs.value.find((row) => row.id === id);
  if (!job) return;
  try {
    await ensureFullContent(job);
    if (revision === expansionRevision && jobs.value.some((row) => row.id === id)) expandedId.value = id;
  } catch (error: unknown) {
    if (revision === expansionRevision) errorMsg.value = localizedError(error);
  }
}

function exportDocument(job: AiAnalysisJobLogRow): AnswerExportDocument {
  return {
    title: `${kindLabel(job.kind)} · ${job.question ?? t('admin.ui.aiJobs.dailySummary')}`,
    kind: kindLabel(job.kind),
    question: job.question,
    range: rangeLabel(job),
    status: statusLabel(job.status),
    model: job.model,
    createdAt: formatTime(job.createdAt),
    finishedAt: formatTime(job.finishedAt),
    answer: job.content ?? '',
  };
}

function exportFilename(job: AiAnalysisJobLogRow): string {
  const kind: string = job.kind === 'summary' ? 'summary' : 'answer';
  const dateRange: string = dateRangeValue(job.fromDate, job.toDate, '-');
  const safeId: string = job.id.replace(/[^a-zA-Z0-9_-]+/gu, '-').slice(0, 48) || 'job';
  return `ai-${kind}-${dateRange}-${safeId}.md`;
}

function exportLabels(): Partial<AnswerExportLabels> {
  return {
    kind: t('admin.ui.aiJobs.kind'),
    question: t('admin.ui.aiJobs.question'),
    range: t('admin.ui.aiJobs.range'),
    status: t('admin.ui.aiJobs.status'),
    model: t('admin.ui.aiJobs.model'),
    createdAt: t('admin.ui.aiJobs.createdTime'),
    finishedAt: t('admin.ui.aiJobs.finishedTime'),
    answer: t('admin.ui.aiJobs.answer'),
    noQuestion: t('admin.ui.aiJobs.dailySummary'),
    unknown: t('admin.ui.aiJobs.unknown'),
  };
}

async function exportJob(job: AiAnalysisJobLogRow): Promise<void> {
  if (!job.content || exportingJobId.value) return;
  exportingJobId.value = job.id;
  try {
    await ensureFullContent(job);
    const document: AnswerExportDocument = exportDocument(job);
    const labels: Partial<AnswerExportLabels> = exportLabels();
    const answer: string = renderMessageReferencesMarkdown(document.answer, (messageId: string): string =>
      buildMessageUrl(job.accountId, job.groupId, messageId),
    );
    const blob: Blob = new Blob([buildAnswerMarkdown({ ...document, answer }, labels)], {
      type: 'text/markdown;charset=utf-8',
    });
    downloadBlob(blob, exportFilename(job));
  } catch (error: unknown) {
    errorMsg.value = localizedError(error, 'admin.ui.aiJobs.exportFailed');
  } finally {
    exportingJobId.value = null;
  }
}

watch([kind, status], () => {
  expansionRevision++;
  expandedId.value = null;
  page.value = 0;
  void load();
});

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleRefresh() {
  if (document.hidden || refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    void load();
  }, 100);
}
const liveJobs: ReturnType<typeof useWebSocket> = useWebSocket(
  (event) => {
    if (event.type !== 'task-updated' || event.task !== 'ai') return;
    const row: (typeof jobs.value)[number] | undefined = jobs.value.find((job) => job.id === event.id);
    if (!row || row.status !== event.status) {
      scheduleRefresh();
      return;
    }
    row.processedChunks = event.processedChunks ?? row.processedChunks;
    row.totalChunks = event.totalChunks ?? row.totalChunks;
  },
  {
    tasks: true,
    ready: ({ isReconnect }) => {
      if (isReconnect) scheduleRefresh();
    },
  },
);
let pollTimer: ReturnType<typeof setInterval> | undefined;
function onVisibilityChange(): void {
  if (!document.hidden) scheduleRefresh();
}

onMounted(() => {
  void load();
  document.addEventListener('visibilitychange', onVisibilityChange);
  pollTimer = setInterval(() => {
    if (document.hidden) return;
    if (!liveJobs.value && hasActiveJobs.value && !loading.value) void load();
  }, 4000);
});
onUnmounted(() => {
  clearTimeout(refreshTimer);
  expansionRevision += 1;
  loadRevision += 1;
  document.removeEventListener('visibilitychange', onVisibilityChange);
  if (pollTimer) clearInterval(pollTimer);
});
</script>

<template>
  <div class="ai-jobs-log">
    <header class="ai-jobs-heading">
      <div class="ai-jobs-heading-copy">
        <div class="section-kicker">{{ $t('admin.ui.aiJobs.kicker') }}</div>
        <h2>{{ $t('admin.ui.aiJobs.title') }}</h2>
        <p>{{ $t('admin.ui.aiJobs.description') }}</p>
      </div>
      <div class="ai-jobs-heading-actions">
        <span class="record-count"
          ><strong>{{ formatNumber(total) }}</strong> {{ $t('admin.ui.aiJobs.records') }}</span
        >
        <button type="button" class="admin-btn secondary" :disabled="loading" @click="load">
          {{ $t('admin.ui.refresh') }}
        </button>
      </div>
    </header>

    <div class="ai-job-controls admin-form-card">
      <div class="filter-heading">
        <span class="admin-field-label">{{ $t('admin.ui.filters') }}</span>
        <span class="total-hint">{{ $t('admin.ui.totalItems', { count: formatNumber(total) }) }}</span>
      </div>
      <label class="admin-field">
        <span class="admin-field-label">{{ $t('admin.ui.aiJobs.kind') }}</span>
        <select
          :value="kind"
          class="admin-control"
          @change="setFilter('kind', ($event.target as HTMLSelectElement).value)"
        >
          <option value="">{{ $t('admin.ui.aiJobs.allKinds') }}</option>
          <option value="ask">{{ $t('admin.ui.aiJobs.kindAsk') }}</option>
          <option value="summary">{{ $t('admin.ui.aiJobs.kindSummary') }}</option>
        </select>
      </label>
      <label class="admin-field">
        <span class="admin-field-label">{{ $t('admin.ui.status') }}</span>
        <select
          :value="status"
          class="admin-control"
          @change="setFilter('status', ($event.target as HTMLSelectElement).value)"
        >
          <option value="">{{ $t('admin.ui.aiJobs.allStatuses') }}</option>
          <option value="queued">{{ $t('admin.ui.aiJobs.statusQueued') }}</option>
          <option value="running">{{ $t('admin.ui.aiJobs.statusRunning') }}</option>
          <option value="succeeded">{{ $t('admin.ui.aiJobs.statusSucceeded') }}</option>
          <option value="failed">{{ $t('admin.ui.aiJobs.statusFailed') }}</option>
        </select>
      </label>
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
            <th>{{ $t('admin.ui.aiJobs.promptMetadata') }}</th>
            <th>{{ $t('admin.ui.aiJobs.result') }}</th>
            <th>{{ $t('admin.ui.actions') }}</th>
          </tr>
        </thead>
        <tbody>
          <template v-for="job in jobs" :key="job.id">
            <tr :class="`row-${job.status}`">
              <td class="time-cell">{{ formatTime(job.createdAt) }}</td>
              <td>{{ kindLabel(job.kind) }}</td>
              <td>
                <span class="status-badge" :class="`badge-${job.status}`">{{ statusLabel(job.status) }}</span>
              </td>
              <td class="question-cell" :title="job.question ?? kindLabel(job.kind)">
                {{ job.question ?? $t('admin.ui.aiJobs.dailySummary') }}
              </td>
              <td class="range-cell">{{ rangeLabel(job) }}</td>
              <td class="progress-cell">{{ progressLabel(job) }}</td>
              <td class="model-cell">{{ job.model ?? '—' }}</td>
              <td class="model-cell">
                {{ job.promptTemplateId }}@v{{ job.promptTemplateVersion
                }}<span v-if="job.promptProfileName">
                  · {{ job.promptProfileName }}@v{{ job.promptProfileVersion }}</span
                >
              </td>
              <td class="result-cell" :title="resultPreview(job)">{{ resultPreview(job) }}</td>
              <td class="actions-cell">
                <button type="button" class="detail-btn" @click="toggleExpanded(job.id)">
                  {{ expandedId === job.id ? $t('admin.ui.aiJobs.collapse') : $t('admin.ui.aiJobs.details') }}
                </button>
              </td>
            </tr>
            <tr v-if="expandedId === job.id" class="detail-row">
              <td colspan="10">
                <div class="job-detail-header">
                  <div>
                    <div class="detail-kicker">{{ $t('admin.ui.aiJobs.detailKicker') }}</div>
                    <strong>{{ job.question ?? $t('admin.ui.aiJobs.dailySummary') }}</strong>
                  </div>
                  <div v-if="job.content" class="job-export-actions">
                    <span class="export-label">{{ $t('admin.ui.aiJobs.exportAnswer') }}</span>
                    <button
                      type="button"
                      class="detail-btn export-btn"
                      :disabled="Boolean(exportingJobId)"
                      @click="exportJob(job)"
                    >
                      {{
                        exportingJobId === job.id
                          ? $t('admin.ui.aiJobs.exporting')
                          : $t('admin.ui.aiJobs.exportMarkdown')
                      }}
                    </button>
                  </div>
                </div>
                <dl class="job-detail-grid">
                  <div>
                    <dt>{{ $t('admin.ui.aiJobs.jobId') }}</dt>
                    <dd class="mono">{{ job.id }}</dd>
                  </div>
                  <div>
                    <dt>{{ $t('admin.ui.aiJobs.accountGroup') }}</dt>
                    <dd class="mono">{{ job.accountId }} / {{ job.groupId }}</dd>
                  </div>
                  <div>
                    <dt>{{ $t('admin.ui.aiJobs.messages') }}</dt>
                    <dd>{{ formatNumber(job.usedMessageCount) }} / {{ formatNumber(job.messageCount) }}</dd>
                  </div>
                  <div>
                    <dt>{{ $t('admin.ui.aiJobs.finishedTime') }}</dt>
                    <dd>{{ formatTime(job.finishedAt) }}</dd>
                  </div>
                  <div>
                    <dt>{{ $t('admin.ui.aiJobs.promptMetadata') }}</dt>
                    <dd class="mono">
                      {{ job.promptTemplateId }}@v{{ job.promptTemplateVersion
                      }}<span v-if="job.promptProfileName">
                        · {{ job.promptProfileName }}@v{{ job.promptProfileVersion }}</span
                      >
                    </dd>
                  </div>
                </dl>
                <div v-if="job.question" class="job-detail-block">
                  <strong>{{ $t('admin.ui.aiJobs.question') }}</strong>
                  <p>{{ job.question }}</p>
                </div>
                <div v-if="job.reasoningContent" class="job-detail-block">
                  <ThinkingTraceCard
                    :content="job.reasoningContent"
                    :effort="job.reasoningEffort"
                    :duration-ms="job.thinkingDurationMs ?? null"
                    :partial="job.status === 'failed'"
                  />
                </div>
                <div v-if="job.content" class="job-detail-block">
                  <strong>{{ $t('admin.ui.aiJobs.answer') }}</strong>
                  <div class="job-answer">
                    <AiAnswer :content="job.content" :account-id="job.accountId" :group-id="job.groupId" />
                  </div>
                </div>
                <div v-if="job.error" class="job-detail-block error-detail">
                  <strong>{{ $t('admin.ui.error') }}</strong>
                  <pre>{{ job.errorCode ? `${job.errorCode}: ` : '' }}{{ job.error }}</pre>
                </div>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>

    <div v-if="totalPages > 1" class="pagination">
      <button
        type="button"
        :disabled="page === 0"
        @click="
          page--;
          load();
        "
      >
        {{ $t('admin.ui.previous') }}
      </button>
      <span>{{ page + 1 }} / {{ totalPages }}</span>
      <button
        type="button"
        :disabled="page >= totalPages - 1"
        @click="
          page++;
          load();
        "
      >
        {{ $t('admin.ui.next') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.ai-jobs-log {
  display: grid;
  gap: 14px;
  min-width: 0;
}
.ai-jobs-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.ai-jobs-heading-copy {
  min-width: 0;
}
.ai-jobs-heading h2 {
  margin: 2px 0 5px;
  font-size: 22px;
}
.ai-jobs-heading p {
  margin: 0;
  color: var(--color-muted);
  font-size: 12px;
}
.ai-jobs-heading-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  justify-content: flex-end;
}
.record-count {
  color: var(--color-muted);
  font-size: 12px;
  white-space: nowrap;
}
.record-count strong {
  color: var(--color-ink);
  font-size: 15px;
}
.ai-job-controls {
  display: flex;
  align-items: end;
  gap: 12px;
  flex-wrap: wrap;
}
.filter-heading {
  display: grid;
  gap: 3px;
  margin-right: auto;
  min-width: 100px;
}
.ai-job-controls .admin-field {
  min-width: 170px;
}
.total-hint {
  color: var(--color-muted);
  font-size: 12px;
  white-space: nowrap;
}
.ai-job-table-wrap {
  max-height: 540px;
  overflow: auto;
  border: 1px solid var(--color-line);
  border-radius: 10px;
}
.table-empty {
  padding: 40px;
  text-align: center;
  color: var(--color-muted);
  font-size: 13px;
}
.table-error,
.error-detail {
  color: var(--color-danger);
}
.ai-job-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  min-width: 1050px;
}
.ai-job-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--color-wash);
  padding: 8px 10px;
  text-align: left;
  font-weight: 600;
  color: var(--color-muted);
  border-bottom: 1px solid var(--color-line);
  white-space: nowrap;
}
.ai-job-table td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--color-line);
  color: var(--color-ink);
  vertical-align: top;
}
.ai-job-table tbody tr:not(.detail-row):hover td {
  background: color-mix(in srgb, var(--color-accent) 5%, var(--color-panel));
}
.ai-job-table tr:last-child td {
  border-bottom: none;
}
.ai-job-table tr.row-running td {
  background: color-mix(in srgb, var(--color-accent) 10%, var(--color-panel));
}
.ai-job-table tr.row-failed td {
  background: color-mix(in srgb, var(--color-danger) 10%, var(--color-panel));
}
.ai-job-table tr.row-succeeded td {
  background: color-mix(in srgb, var(--color-ok) 6%, var(--color-panel));
}
.time-cell,
.range-cell,
.progress-cell,
.model-cell {
  white-space: nowrap;
  color: var(--color-muted);
}
.question-cell,
.result-cell {
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.result-cell {
  max-width: 300px;
}
.status-badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}
.badge-queued {
  background: var(--color-wash);
  color: var(--color-muted);
}
.badge-running {
  background: color-mix(in srgb, var(--color-accent) 18%, var(--color-panel));
  color: var(--color-accent);
}
.badge-succeeded {
  background: var(--color-ok-soft);
  color: var(--color-ok);
}
.badge-failed {
  background: color-mix(in srgb, var(--color-danger) 16%, var(--color-panel));
  color: var(--color-danger);
}
.actions-cell {
  position: sticky;
  right: 0;
  background: var(--color-panel);
  box-shadow: -6px 0 10px color-mix(in srgb, var(--color-ink) 8%, transparent);
}
.detail-btn {
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-panel);
  color: var(--color-ink);
  padding: 3px 9px;
  font-size: 11px;
  white-space: nowrap;
}
.detail-btn:hover:not(:disabled) {
  border-color: var(--color-accent);
  color: var(--color-accent);
}
.detail-btn:disabled {
  opacity: 0.55;
  cursor: wait;
}
.detail-row td {
  background: var(--color-surface);
}
.job-detail-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 2px 0 14px;
}
.detail-kicker,
.export-label {
  color: var(--color-muted);
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
}
.job-export-actions {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  justify-content: flex-end;
}
.export-btn {
  font-size: 11px;
}
.job-detail-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
  margin: 0 0 12px;
}
.job-detail-grid div {
  display: grid;
  gap: 3px;
}
.job-detail-grid dt {
  color: var(--color-muted);
  font-size: 10px;
}
.job-detail-grid dd {
  margin: 0;
}
.mono {
  font-family: var(--font-family-mono);
  font-size: 11px;
  overflow-wrap: anywhere;
}
.job-detail-block {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  gap: 4px;
  margin-top: 10px;
}
.job-detail-block p {
  margin: 0;
  white-space: pre-wrap;
}
.job-detail-block pre {
  margin: 0;
  padding: 10px;
  max-height: 320px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: var(--color-panel);
  border: 1px solid var(--color-line);
  border-radius: 6px;
  font: inherit;
  line-height: 1.5;
}
.job-answer {
  margin: 0;
  padding: 10px;
  max-height: 320px;
  overflow: auto;
  background: var(--color-panel);
  border: 1px solid var(--color-line);
  border-radius: 6px;
  font: inherit;
  line-height: 1.5;
}
.pagination {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  font-size: 13px;
  color: var(--color-muted);
}
.pagination button {
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-panel);
  padding: 4px 12px;
  font-size: 12px;
}
.pagination button:disabled {
  opacity: 0.4;
}
@media (max-width: 720px) {
  .ai-jobs-heading {
    display: grid;
  }
  .ai-jobs-heading-actions {
    justify-content: flex-start;
  }
  .ai-job-controls {
    align-items: stretch;
  }
  .filter-heading {
    flex-basis: 100%;
  }
  .job-detail-header {
    align-items: flex-start;
    flex-direction: column;
  }
  .job-export-actions {
    justify-content: flex-start;
  }
  .job-detail-grid {
    grid-template-columns: 1fr 1fr;
  }
}
</style>
