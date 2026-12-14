<script setup lang="ts">
import { useWebSocket } from '../composables/useWebSocket';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  cancelExportJob,
  deleteExportJob,
  exportJobDownloadUrl,
  listExportJobs,
  retryExportJob,
  type ExportJob,
  type ExportJobProgress,
  type ExportJobStatus,
  type ExportProgressStage,
} from '../api/admin';
import type { Group } from '../types';
import { localizedError } from '../utils/api';
import { downloadUrlWithProgress, type DownloadProgress } from '../utils/download';
import { formatBytes, formatNumber, formatTime } from '../utils/format';

type JobFilter = 'all' | 'ready' | 'active' | 'failed';

const KNOWN_STAGES: ReadonlySet<ExportProgressStage> = new Set<ExportProgressStage>([
  'queued',
  'querying',
  'fetching_assets',
  'formatting',
  'packaging',
  'finalizing',
]);

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set<string>([
  'EXPORT_CANCELED',
  'EXPORT_TIMEOUT',
  'EXPORT_TOO_LARGE',
  'EXPORT_FAILED',
]);

const props = defineProps<{
  refreshKey: number;
  groupsByAccount?: Map<string, Group[]>;
  highlightJobId?: string | null;
}>();

const emit = defineEmits<{
  'reuse-job': [job: ExportJob];
}>();

const jobs = ref<ExportJob[]>([]);
const initialLoaded = ref<boolean>(false);
const errorMessage = ref<string>('');
const downloadingJobId = ref<string | null>(null);
const downloadProgress = ref<DownloadProgress | null>(null);
const busyActionById = ref<Record<string, 'cancel' | 'retry' | 'delete'>>({});
const refreshing = ref<boolean>(false);
const statusFilter = ref<JobFilter>('all');
const nowMs = ref<number>(Date.now());
const highlightedId = ref<string | null>(null);

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let elapsedTimer: ReturnType<typeof setInterval> | undefined;
let highlightTimer: ReturnType<typeof setTimeout> | undefined;
let listController: AbortController | null = null;
let downloadController: AbortController | null = null;
let refreshGeneration: number = 0;

function isJobActive(job: ExportJob): boolean {
  return job.status === 'queued' || job.status === 'running';
}

function isJobFailedOrCanceled(job: ExportJob): boolean {
  return job.status === 'failed' || job.status === 'canceled';
}

function isJobExpired(job: ExportJob): boolean {
  return job.expiresAt !== null && job.expiresAt <= nowMs.value;
}

const hasActiveJobs = computed<boolean>(() => jobs.value.some(isJobActive));

const filterCounts = computed<Record<JobFilter, number>>(() => {
  let ready = 0;
  let active = 0;
  let failed = 0;
  for (const job of jobs.value) {
    if (job.status === 'ready') ready++;
    else if (isJobActive(job)) active++;
    else if (isJobFailedOrCanceled(job)) failed++;
  }
  return { all: jobs.value.length, ready, active, failed };
});

function scheduleRefresh(): void {
  if (document.hidden || refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    void refreshJobs();
  }, 100);
}

const liveJobs: ReturnType<typeof useWebSocket> = useWebSocket(
  (event) => {
    if (event.type !== 'task-updated' || event.task !== 'export') return;
    const raw = event as unknown as {
      id: string;
      status: ExportJobStatus;
      progress?: ExportJobProgress;
    };
    const idx: number = jobs.value.findIndex((job) => job.id === raw.id);
    if (idx >= 0 && (raw.status === 'queued' || raw.status === 'running')) {
      const existing: ExportJob = jobs.value[idx];
      const updated: ExportJob = {
        ...existing,
        status: raw.status,
        progress: raw.progress ?? existing.progress,
      };
      jobs.value = [...jobs.value.slice(0, idx), updated, ...jobs.value.slice(idx + 1)];
      if (existing.status !== raw.status) scheduleRefresh();
      return;
    }
    scheduleRefresh();
  },
  {
    tasks: true,
    ready: ({ isReconnect }) => {
      if (isReconnect) scheduleRefresh();
    },
  },
);

function clearPollTimer(): void {
  if (pollTimer !== undefined) {
    clearTimeout(pollTimer);
    pollTimer = undefined;
  }
}

function schedulePoll(): void {
  clearPollTimer();
  if (typeof document !== 'undefined' && document.hidden) return;
  if (liveJobs.value) {
    // Safety resync while jobs are active even when WebSocket is live.
    if (!hasActiveJobs.value) return;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      void refreshJobs();
    }, 15_000);
    return;
  }
  const delayMs: number = hasActiveJobs.value ? 2_000 : 30_000;
  pollTimer = setTimeout(() => {
    pollTimer = undefined;
    void refreshJobs();
  }, delayMs);
}

function syncElapsedTimer(): void {
  const shouldTick: boolean = hasActiveJobs.value && (typeof document === 'undefined' || !document.hidden);
  if (shouldTick && !elapsedTimer) {
    nowMs.value = Date.now();
    elapsedTimer = setInterval(() => {
      nowMs.value = Date.now();
    }, 1_000);
  } else if (!shouldTick && elapsedTimer) {
    clearInterval(elapsedTimer);
    elapsedTimer = undefined;
  }
}

async function refreshJobs(): Promise<void> {
  listController?.abort();
  const controller = new AbortController();
  listController = controller;
  const generation: number = ++refreshGeneration;
  refreshing.value = true;
  try {
    const result: ExportJob[] = await listExportJobs(controller.signal);
    if (generation !== refreshGeneration) return;
    jobs.value = result;
    nowMs.value = Date.now();
    initialLoaded.value = true;
    errorMessage.value = '';
  } catch (error: unknown) {
    if (controller.signal.aborted || generation !== refreshGeneration) return;
    initialLoaded.value = true;
    errorMessage.value = localizedError(error);
  } finally {
    if (generation === refreshGeneration) {
      refreshing.value = false;
      schedulePoll();
    }
  }
}

function onVisibilityChange(): void {
  syncElapsedTimer();
  if (document.hidden) {
    clearPollTimer();
  } else {
    nowMs.value = Date.now();
    scheduleRefresh();
    schedulePoll();
  }
}

watch(
  () => props.refreshKey,
  () => {
    void refreshJobs();
  },
);

watch(
  () => props.highlightJobId,
  (id) => {
    if (!id) return;
    highlightedId.value = id;
    if (highlightTimer) clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => {
      highlightedId.value = null;
      highlightTimer = undefined;
    }, 3_200);
  },
);

watch([hasActiveJobs, liveJobs], () => {
  syncElapsedTimer();
  schedulePoll();
});

onMounted(() => {
  void refreshJobs();
  document.addEventListener('visibilitychange', onVisibilityChange);
});

onUnmounted(() => {
  document.removeEventListener('visibilitychange', onVisibilityChange);
  clearTimeout(refreshTimer);
  clearTimeout(highlightTimer);
  clearPollTimer();
  if (elapsedTimer) clearInterval(elapsedTimer);
  listController?.abort();
  downloadController?.abort();
  refreshGeneration++;
});

const visibleJobs = computed<ExportJob[]>(() => {
  if (statusFilter.value === 'ready') {
    return jobs.value.filter((job) => job.status === 'ready');
  }
  if (statusFilter.value === 'active') {
    return jobs.value.filter(isJobActive);
  }
  if (statusFilter.value === 'failed') {
    return jobs.value.filter(isJobFailedOrCanceled);
  }
  return jobs.value;
});

function jobTime(value: number | null): string {
  return value === null ? '' : formatTime(value / 1000);
}

function formatDuration(ms: number): string {
  const totalSec: number = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins: number = Math.floor(totalSec / 60);
  const secs: number = totalSec % 60;
  if (mins < 60) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  const hrs: number = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

function jobElapsedText(job: ExportJob): string {
  const start: number = job.startedAt ?? job.createdAt;
  if (!start) return '';
  return formatDuration(Math.max(0, nowMs.value - start));
}

function progressPercent(job: ExportJob): number | null {
  const p = job.progress;
  if (!p) return null;
  if (typeof p.percent === 'number' && Number.isFinite(p.percent)) {
    return Math.max(0, Math.min(100, Math.round(p.percent)));
  }
  if (typeof p.total === 'number' && p.total > 0 && Number.isFinite(p.processed)) {
    return Math.max(0, Math.min(100, Math.round((p.processed / p.total) * 100)));
  }
  return null;
}

function progressStageKey(job: ExportJob): string {
  const stage = job.progress?.stage;
  if (stage && KNOWN_STAGES.has(stage)) return `admin.ui.exportStage.${stage}`;
  return job.status === 'queued' ? 'admin.ui.exportStage.queued' : 'admin.ui.exportStage.formatting';
}

function errorKeyForJob(job: ExportJob): string | null {
  if (!job.errorCode) return null;
  if (job.errorCode === 'NO_MESSAGES') return 'admin.ui.exportNoMessages';
  if (KNOWN_ERROR_CODES.has(job.errorCode)) return `admin.ui.exportError.${job.errorCode}`;
  return null;
}

const groupNameMap = computed<Map<string, string>>(() => {
  const map = new Map<string, string>();
  if (!props.groupsByAccount) return map;
  for (const [accountId, groups] of props.groupsByAccount.entries()) {
    for (const group of groups) {
      if (group.name) map.set(`${accountId}\0${group.groupId}`, group.name);
    }
  }
  return map;
});

function resolveGroupName(job: ExportJob): string {
  return groupNameMap.value.get(`${job.accountId}\0${job.groupId}`) ?? '';
}

function formatBadgeClass(fmt: string): string {
  const normalized: string = fmt.toLowerCase();
  if (normalized === 'xlsx' || normalized === 'csv' || normalized === 'json' || normalized === 'zip') {
    return `fmt-${normalized}`;
  }
  return 'fmt-default';
}

function setJobBusy(id: string, action: 'cancel' | 'retry' | 'delete' | null): void {
  const next = { ...busyActionById.value };
  if (action) next[id] = action;
  else delete next[id];
  busyActionById.value = next;
}

async function download(job: ExportJob): Promise<void> {
  if (downloadingJobId.value) return;
  downloadController?.abort();
  const controller = new AbortController();
  downloadController = controller;
  downloadingJobId.value = job.id;
  downloadProgress.value = { loaded: 0, total: job.size ?? null, percent: null };
  errorMessage.value = '';
  try {
    await downloadUrlWithProgress(exportJobDownloadUrl(job.id), {
      fallbackFilename: job.filename ?? `export.${job.format}`,
      signal: controller.signal,
      onProgress: (progress) => {
        if (downloadingJobId.value === job.id) {
          downloadProgress.value = progress;
        }
      },
    });
  } catch (error: unknown) {
    if (!controller.signal.aborted) {
      errorMessage.value = localizedError(error, 'admin.ui.downloadFailed');
    }
  } finally {
    if (downloadController === controller) downloadController = null;
    if (downloadingJobId.value === job.id) {
      downloadingJobId.value = null;
      downloadProgress.value = null;
    }
  }
}

async function onCancelJob(job: ExportJob): Promise<void> {
  if (busyActionById.value[job.id]) return;
  setJobBusy(job.id, 'cancel');
  errorMessage.value = '';
  try {
    const updated: ExportJob = await cancelExportJob(job.id);
    jobs.value = jobs.value.map((item) => (item.id === job.id ? updated : item));
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.exportJobCancelFailed');
  } finally {
    setJobBusy(job.id, null);
  }
}

async function onRetryJob(job: ExportJob): Promise<void> {
  if (busyActionById.value[job.id]) return;
  setJobBusy(job.id, 'retry');
  errorMessage.value = '';
  try {
    const created: ExportJob = await retryExportJob(job.id);
    highlightedId.value = created.id;
    if (highlightTimer) clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => {
      highlightedId.value = null;
      highlightTimer = undefined;
    }, 3_200);
    await refreshJobs();
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.exportJobRetryFailed');
  } finally {
    setJobBusy(job.id, null);
  }
}

async function onDeleteJob(job: ExportJob): Promise<void> {
  if (busyActionById.value[job.id] || downloadingJobId.value === job.id) return;
  setJobBusy(job.id, 'delete');
  errorMessage.value = '';
  try {
    await deleteExportJob(job.id);
    jobs.value = jobs.value.filter((item) => item.id !== job.id);
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.exportJobDeleteFailed');
  } finally {
    setJobBusy(job.id, null);
  }
}

function onReuseJob(job: ExportJob): void {
  emit('reuse-job', job);
}
</script>

<template>
  <section class="export-jobs-panel admin-form-card" aria-labelledby="export-jobs-heading">
    <header class="export-jobs-heading">
      <div class="export-jobs-copy">
        <div class="export-jobs-title-row">
          <h3 id="export-jobs-heading" class="export-jobs-title">{{ $t('admin.ui.exportJobsTitle') }}</h3>
          <span v-if="jobs.length" class="export-jobs-count">{{ jobs.length }}</span>
          <span v-if="liveJobs" class="export-jobs-live">
            <span class="live-dot" aria-hidden="true"></span>
            {{ $t('admin.ui.exportJobsLive') }}
          </span>
        </div>
        <p class="export-jobs-description">{{ $t('admin.ui.exportJobsHint') }}</p>
      </div>
      <button
        type="button"
        class="admin-btn secondary refresh-btn"
        :disabled="refreshing"
        :aria-busy="refreshing"
        @click="refreshJobs"
      >
        <svg
          class="refresh-icon"
          :class="{ spinning: refreshing }"
          viewBox="0 0 16 16"
          width="13"
          height="13"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.61" />
          <path d="M13.5 2.75v2.75h-2.75" />
        </svg>
        {{ $t('admin.ui.exportRefresh') }}
      </button>
    </header>

    <div v-if="jobs.length" class="jobs-filter-bar admin-segmented" role="group">
      <button
        type="button"
        :class="{ active: statusFilter === 'all' }"
        :aria-pressed="statusFilter === 'all'"
        @click="statusFilter = 'all'"
      >
        <span>{{ $t('admin.ui.exportJobsFilterAll') }}</span>
        <span class="filter-count">{{ filterCounts.all }}</span>
      </button>
      <button
        type="button"
        :class="{ active: statusFilter === 'ready' }"
        :aria-pressed="statusFilter === 'ready'"
        @click="statusFilter = 'ready'"
      >
        <span>{{ $t('admin.ui.exportJobsFilterReady') }}</span>
        <span class="filter-count">{{ filterCounts.ready }}</span>
      </button>
      <button
        type="button"
        :class="{ active: statusFilter === 'active' }"
        :aria-pressed="statusFilter === 'active'"
        @click="statusFilter = 'active'"
      >
        <span>{{ $t('admin.ui.exportJobsFilterActive') }}</span>
        <span class="filter-count">{{ filterCounts.active }}</span>
      </button>
      <button
        type="button"
        :class="{ active: statusFilter === 'failed' }"
        :aria-pressed="statusFilter === 'failed'"
        @click="statusFilter = 'failed'"
      >
        <span>{{ $t('admin.ui.exportJobsFilterFailed') }}</span>
        <span class="filter-count">{{ filterCounts.failed }}</span>
      </button>
    </div>

    <p v-if="errorMessage" class="admin-feedback error" role="alert">{{ errorMessage }}</p>

    <div v-if="!initialLoaded && refreshing" class="export-jobs-skeleton" aria-busy="true">
      <div v-for="n in 3" :key="n" class="skeleton-job-card">
        <div class="skeleton-row">
          <div class="admin-skeleton skeleton-badge"></div>
          <div class="admin-skeleton skeleton-title"></div>
        </div>
        <div class="admin-skeleton skeleton-meta"></div>
      </div>
    </div>

    <div v-else-if="!jobs.length" class="export-jobs-empty">
      <div class="empty-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6">
          <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
          <path d="M14 3v5h5" />
          <path d="M12 11v6" />
          <path d="M9.5 14.5 12 17l2.5-2.5" />
        </svg>
      </div>
      <p class="empty-title">{{ $t('admin.ui.exportJobsEmpty') }}</p>
      <p class="empty-hint">{{ $t('admin.ui.exportJobsEmptyHint') }}</p>
    </div>

    <div v-else-if="!visibleJobs.length" class="export-jobs-empty compact">
      <p class="empty-title">{{ $t('admin.ui.exportJobsFilterEmpty') }}</p>
    </div>

    <ul v-else class="export-job-list">
      <li
        v-for="job in visibleJobs"
        :key="job.id"
        class="export-job"
        :class="[
          `job-${job.status}`,
          { 'is-expired': job.status === 'ready' && isJobExpired(job), 'is-highlighted': highlightedId === job.id },
        ]"
      >
        <div class="export-job-main">
          <div class="export-job-title-row">
            <span class="format-badge" :class="formatBadgeClass(job.format)">
              {{ job.format.toUpperCase() }}
            </span>
            <strong>{{ job.filename || `${job.groupId} · ${job.format.toUpperCase()}` }}</strong>
          </div>

          <div class="export-job-meta">
            <span v-if="resolveGroupName(job)" class="meta-group">{{ resolveGroupName(job) }}</span>
            <span>{{
              job.kind === 'user' ? $t('admin.ui.userExportTitle') : $t('admin.ui.exportMessages')
            }}</span>
            <span>{{ jobTime(job.createdAt) }}</span>
            <span v-if="formatBytes(job.size)" class="meta-size">{{ formatBytes(job.size) }}</span>
          </div>

          <div
            v-if="job.params && (job.params.from || job.params.to || job.params.keyword || job.params.senderUid)"
            class="export-job-params"
          >
            <span v-if="job.params.from || job.params.to" class="param-chip">
              {{ job.params.from || '…' }} ~ {{ job.params.to || '…' }}
            </span>
            <span v-if="job.params.keyword" class="param-chip accent">
              {{ $t('admin.ui.exportJobParamKeyword', { keyword: job.params.keyword }) }}
            </span>
            <span v-if="job.params.senderUid" class="param-chip mono">
              {{ $t('admin.ui.exportJobParamSender', { uid: job.params.senderUid }) }}
            </span>
          </div>

          <!-- Active multi-stage progress bar -->
          <div v-if="isJobActive(job)" class="export-job-progress" role="status" aria-live="polite">
            <div class="progress-header">
              <span class="progress-stage">{{ $t(progressStageKey(job)) }}</span>
              <span v-if="progressPercent(job) !== null" class="progress-percent">
                {{ progressPercent(job) }}%
              </span>
              <span v-else-if="jobElapsedText(job)" class="progress-elapsed">
                {{ $t('admin.ui.exportJobElapsed', { duration: jobElapsedText(job) }) }}
              </span>
            </div>
            <div class="admin-progress-track">
              <div
                class="admin-progress-fill"
                :class="{ 'is-indeterminate': progressPercent(job) === null }"
                :style="progressPercent(job) !== null ? { width: `${progressPercent(job)}%` } : undefined"
              ></div>
            </div>
            <div class="progress-details">
              <span v-if="job.progress?.total && job.progress.total > 0">
                {{
                  $t('admin.ui.exportJobProgressRows', {
                    processed: formatNumber(job.progress.processed),
                    total: formatNumber(job.progress.total),
                  })
                }}
              </span>
              <span v-else-if="(job.progress?.processed ?? 0) > 0">
                {{
                  $t('admin.ui.exportJobProgressProcessed', {
                    processed: formatNumber(job.progress?.processed ?? 0),
                  })
                }}
              </span>
              <span v-if="job.progress?.assetsTotal && job.progress.assetsTotal > 0">
                {{
                  $t('admin.ui.exportJobProgressAssets', {
                    done: formatNumber(job.progress.assetsDone ?? 0),
                    total: formatNumber(job.progress.assetsTotal),
                  })
                }}
              </span>
              <span v-if="formatBytes(job.progress?.bytesWritten)" class="meta-size">
                {{ formatBytes(job.progress?.bytesWritten) }}
              </span>
              <span v-if="progressPercent(job) !== null && jobElapsedText(job)" class="progress-elapsed">
                {{ $t('admin.ui.exportJobElapsed', { duration: jobElapsedText(job) }) }}
              </span>
            </div>
          </div>

          <!-- Streaming download progress bar -->
          <div
            v-if="downloadingJobId === job.id && downloadProgress"
            class="export-job-progress download-progress"
            role="status"
            aria-live="polite"
          >
            <div class="progress-header">
              <span class="progress-stage">
                {{
                  downloadProgress.percent !== null
                    ? $t('admin.ui.exportDownloadProgress', { percent: downloadProgress.percent })
                    : downloadProgress.loaded > 0
                      ? $t('admin.ui.exportDownloadLoaded', { size: formatBytes(downloadProgress.loaded) })
                      : $t('admin.ui.exportDownloading')
                }}
              </span>
              <span v-if="downloadProgress.total && downloadProgress.loaded > 0" class="meta-size">
                {{ formatBytes(downloadProgress.loaded) }} / {{ formatBytes(downloadProgress.total) }}
              </span>
            </div>
            <div class="admin-progress-track">
              <div
                class="admin-progress-fill is-ok"
                :class="{ 'is-indeterminate': downloadProgress.percent === null }"
                :style="
                  downloadProgress.percent !== null ? { width: `${downloadProgress.percent}%` } : undefined
                "
              ></div>
            </div>
          </div>

          <div v-if="job.result" class="export-job-metrics">
            <span class="metric-chip">
              {{ $t('admin.ui.exportJobMessagesCount', { count: formatNumber(job.result.messageCount) }) }}
            </span>
            <span v-if="job.result.assetCount" class="metric-chip">
              {{ $t('admin.ui.exportJobAssetsCount', { count: formatNumber(job.result.assetCount) }) }}
            </span>
            <span v-if="job.result.truncated" class="metric-chip warn">
              {{
                job.result.rowLimit
                  ? $t('admin.ui.exportJobTruncated', { limit: formatNumber(job.result.rowLimit) })
                  : $t('admin.ui.exportJobTruncatedGeneric')
              }}
            </span>
            <span v-if="(job.result.failedAssetCount ?? 0) > 0" class="metric-chip warn">
              {{
                $t('admin.ui.exportJobFailedAssets', {
                  count: formatNumber(job.result.failedAssetCount ?? 0),
                })
              }}
            </span>
          </div>

          <div v-if="job.expiresAt && !isJobExpired(job)" class="export-job-expiry">
            {{ $t('admin.ui.exportExpires', { time: jobTime(job.expiresAt) }) }}
          </div>
          <div v-else-if="job.expiresAt && isJobExpired(job)" class="export-job-expiry expired">
            {{ $t('admin.ui.exportJobExpired') }} · {{ jobTime(job.expiresAt) }}
          </div>
        </div>

        <div class="export-job-actions">
          <span
            class="export-job-status"
            :class="job.status === 'ready' && isJobExpired(job) ? 'status-expired' : `status-${job.status}`"
          >
            <span v-if="job.status === 'running'" class="status-spinner" aria-hidden="true"></span>
            <span v-else class="status-dot" aria-hidden="true"></span>
            {{
              job.status === 'ready' && isJobExpired(job)
                ? $t('admin.ui.exportJobExpired')
                : $t(`admin.ui.exportStatus.${job.status}`)
            }}
          </span>

          <div class="job-action-buttons">
            <button
              v-if="job.status === 'ready' && !isJobExpired(job)"
              type="button"
              class="admin-btn download-job-btn"
              :disabled="downloadingJobId !== null || Boolean(busyActionById[job.id])"
              :aria-busy="downloadingJobId === job.id"
              @click="download(job)"
            >
              <svg
                v-if="downloadingJobId !== job.id"
                viewBox="0 0 16 16"
                width="13"
                height="13"
                fill="none"
                stroke="currentColor"
                stroke-width="1.7"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M8 2.5v8" />
                <path d="m4.75 7.75 3.25 3.25 3.25-3.25" />
                <path d="M2.5 13h11" />
              </svg>
              {{
                downloadingJobId === job.id ? $t('admin.ui.exportDownloading') : $t('admin.ui.exportDownload')
              }}
            </button>

            <button
              v-if="isJobActive(job)"
              type="button"
              class="admin-btn secondary compact-job-btn danger-outline"
              :disabled="Boolean(busyActionById[job.id])"
              @click="onCancelJob(job)"
            >
              {{
                busyActionById[job.id] === 'cancel'
                  ? $t('admin.ui.exportJobCanceling')
                  : $t('admin.ui.exportJobCancel')
              }}
            </button>

            <button
              v-if="isJobFailedOrCanceled(job)"
              type="button"
              class="admin-btn secondary compact-job-btn"
              :disabled="Boolean(busyActionById[job.id])"
              @click="onRetryJob(job)"
            >
              {{
                busyActionById[job.id] === 'retry'
                  ? $t('admin.ui.exportJobRetrying')
                  : $t('admin.ui.exportJobRetry')
              }}
            </button>

            <button
              v-if="job.status === 'ready' && isJobExpired(job)"
              type="button"
              class="admin-btn secondary compact-job-btn"
              @click="onReuseJob(job)"
            >
              {{ $t('admin.ui.exportJobReexport') }}
            </button>

            <button
              v-else-if="job.params && !isJobActive(job)"
              type="button"
              class="icon-job-btn"
              :title="$t('admin.ui.exportJobReuse')"
              :aria-label="$t('admin.ui.exportJobReuse')"
              @click="onReuseJob(job)"
            >
              <svg
                viewBox="0 0 16 16"
                width="13"
                height="13"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M3 8a5 5 0 1 1 1.4 3.5" />
                <path d="M3 4.5V8h3.5" />
              </svg>
            </button>

            <button
              v-if="!isJobActive(job)"
              type="button"
              class="icon-job-btn danger"
              :disabled="Boolean(busyActionById[job.id]) || downloadingJobId === job.id"
              :title="$t('admin.ui.exportJobDelete')"
              :aria-label="$t('admin.ui.exportJobDelete')"
              @click="onDeleteJob(job)"
            >
              <svg
                viewBox="0 0 16 16"
                width="13"
                height="13"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M3 4.5h10" />
                <path d="M6 4.5V3h4v1.5" />
                <path d="M4.5 4.5 5.2 13h5.6l.7-8.5" />
              </svg>
            </button>
          </div>

          <span
            v-if="isJobFailedOrCanceled(job) && (errorKeyForJob(job) || job.errorCode || job.errorMessage)"
            class="job-error-note"
            :title="job.errorMessage || undefined"
          >
            {{
              errorKeyForJob(job)
                ? $t(errorKeyForJob(job)!)
                : job.errorCode
                  ? $t('admin.ui.exportJobFailedCode', { code: job.errorCode })
                  : job.errorMessage
            }}
          </span>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.export-jobs-panel {
  max-width: none;
  display: grid;
  gap: 14px;
}

.export-jobs-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--color-line);
}

.export-jobs-copy {
  min-width: 0;
}

.export-jobs-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.export-jobs-title {
  margin: 0;
  font-weight: 700;
  font-size: 15px;
}

.export-jobs-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--color-wash);
  border: 1px solid var(--color-line);
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 11px;
  font-weight: 600;
}

.export-jobs-live {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--color-ok-soft);
  color: var(--color-ok);
  font-size: 11px;
  font-weight: 600;
}

.live-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.export-jobs-description {
  margin: 4px 0 0;
  color: var(--color-muted);
  font-size: 12px;
  line-height: 1.45;
}

.refresh-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 6px 11px;
  font-size: 12px;
  flex-shrink: 0;
}

.refresh-icon.spinning {
  animation: job-spin 800ms linear infinite;
}

.jobs-filter-bar {
  width: 100%;
  min-height: 34px;
}

.jobs-filter-bar > button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 6px 8px;
  font-size: 11.5px;
}

.filter-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 999px;
  background: color-mix(in srgb, currentColor 14%, transparent);
  font-family: var(--font-family-mono);
  font-size: 10px;
  font-weight: 700;
}

.export-jobs-skeleton {
  display: grid;
  gap: 10px;
}

.skeleton-job-card {
  display: grid;
  gap: 9px;
  padding: 13px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
}

.skeleton-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.skeleton-badge {
  width: 42px;
  height: 18px;
}

.skeleton-title {
  flex: 1;
  height: 16px;
  max-width: 210px;
}

.skeleton-meta {
  width: 72%;
  height: 12px;
}

.export-jobs-empty {
  display: grid;
  justify-items: center;
  text-align: center;
  gap: 6px;
  padding: 28px 16px;
  border: 1px dashed var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
}

.export-jobs-empty.compact {
  padding: 18px 16px;
}

.empty-icon {
  display: grid;
  place-items: center;
  width: 38px;
  height: 38px;
  border-radius: 10px;
  background: var(--color-wash);
  color: var(--color-muted);
}

.empty-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--color-ink);
}

.empty-hint {
  margin: 0;
  max-width: 300px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-muted);
}

.export-job-list {
  list-style: none;
  margin: 0;
  padding: 0 2px 0 0;
  display: grid;
  gap: 10px;
  max-height: 460px;
  overflow-y: auto;
}

@media (min-width: 1100px) {
  .export-job-list {
    max-height: calc(100vh - 260px);
  }
}

.export-job {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  padding: 12px 13px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
  transition:
    border-color 140ms ease,
    box-shadow 180ms ease;
}

.export-job:hover {
  border-color: color-mix(in srgb, var(--color-muted) 45%, var(--color-line));
}

.export-job.is-expired {
  opacity: 0.78;
}

.export-job.is-highlighted {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px var(--color-accent-soft);
}

.export-job-main {
  min-width: 0;
  flex: 1;
  display: grid;
  gap: 6px;
}

.export-job-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.export-job strong {
  font-size: 13px;
  line-height: 1.35;
  overflow-wrap: anywhere;
}

.format-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 6px;
  font-family: var(--font-family-mono);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.04em;
  flex-shrink: 0;
}

.format-badge.fmt-xlsx {
  background: var(--color-ok-soft);
  color: var(--color-ok);
}

.format-badge.fmt-csv {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.format-badge.fmt-json {
  background: color-mix(in srgb, var(--color-warn) 15%, transparent);
  color: var(--color-warn);
}

.format-badge.fmt-zip {
  background: color-mix(in srgb, var(--color-chart-bar) 18%, transparent);
  color: var(--color-chart-bar);
}

.format-badge.fmt-default {
  background: var(--color-wash);
  color: var(--color-muted);
}

.export-job-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 10px;
  color: var(--color-muted);
  font-size: 12px;
  line-height: 1.4;
}

.meta-group {
  color: var(--color-ink);
  font-weight: 500;
}

.meta-size {
  font-family: var(--font-family-mono);
  font-size: 11px;
}

.export-job-params {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.param-chip {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 1px 7px;
  border-radius: 6px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-size: 11px;
  line-height: 1.45;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.param-chip.accent {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.param-chip.mono {
  font-family: var(--font-family-mono);
}

.export-job-progress {
  display: grid;
  gap: 5px;
  margin-top: 2px;
  padding: 8px 9px;
  border-radius: 8px;
  border: 1px solid var(--color-line);
  background: var(--color-wash);
}

.progress-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
}

.progress-stage {
  color: var(--color-ink);
  font-weight: 600;
}

.progress-percent {
  font-family: var(--font-family-mono);
  font-weight: 700;
  color: var(--color-accent);
}

.progress-details {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 10px;
  color: var(--color-muted);
  font-size: 11px;
}

.progress-elapsed {
  font-family: var(--font-family-mono);
  color: var(--color-muted);
  font-size: 10.5px;
}

.export-job-metrics {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.metric-chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--color-wash);
  border: 1px solid var(--color-line);
  color: var(--color-muted);
  font-size: 11px;
  line-height: 1.35;
}

.metric-chip.warn {
  border-color: color-mix(in srgb, var(--color-warn) 35%, transparent);
  background: color-mix(in srgb, var(--color-warn) 12%, transparent);
  color: var(--color-warn);
}

.export-job-expiry {
  color: var(--color-muted);
  font-size: 11px;
  line-height: 1.35;
}

.export-job-expiry.expired {
  color: var(--color-warn);
}

.export-job-actions {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 7px;
  flex-shrink: 0;
}

.job-action-buttons {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-wrap: wrap;
}

.export-job-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 9px;
  border-radius: 999px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.export-job-status.status-running {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.export-job-status.status-ready {
  background: var(--color-ok-soft);
  color: var(--color-ok);
}

.export-job-status.status-failed {
  background: color-mix(in srgb, var(--color-danger) 12%, transparent);
  color: var(--color-danger);
}

.export-job-status.status-canceled,
.export-job-status.status-expired {
  background: color-mix(in srgb, var(--color-warn) 13%, transparent);
  color: var(--color-warn);
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.status-spinner {
  width: 10px;
  height: 10px;
  border: 1.7px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: job-spin 700ms linear infinite;
}

.download-job-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 30px;
  padding: 5px 11px;
  font-size: 12px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
}

.download-job-btn:hover:not(:disabled) {
  background: var(--color-accent-h);
}

.compact-job-btn {
  min-height: 30px;
  padding: 5px 10px;
  font-size: 12px;
}

.compact-job-btn.danger-outline:hover:not(:disabled) {
  border-color: var(--color-danger);
  color: var(--color-danger);
  background: color-mix(in srgb, var(--color-danger) 10%, transparent);
}

.icon-job-btn {
  display: inline-grid;
  place-items: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-muted);
  cursor: pointer;
  transition:
    border-color 120ms ease,
    background-color 120ms ease,
    color 120ms ease;
}

.icon-job-btn:hover:not(:disabled) {
  border-color: var(--color-muted);
  background: var(--color-wash);
  color: var(--color-ink);
}

.icon-job-btn.danger:hover:not(:disabled) {
  border-color: var(--color-danger);
  background: color-mix(in srgb, var(--color-danger) 10%, transparent);
  color: var(--color-danger);
}

.icon-job-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.job-error-note {
  font-size: 11px;
  color: var(--color-danger);
  text-align: right;
  max-width: 170px;
}

@keyframes job-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 520px) {
  .jobs-filter-bar {
    grid-auto-flow: row;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .jobs-filter-bar > button {
    border-right: 0;
    border-bottom: 1px solid var(--color-line);
  }

  .jobs-filter-bar > button:nth-child(odd) {
    border-right: 1px solid var(--color-line);
  }

  .jobs-filter-bar > button:nth-last-child(-n + 2) {
    border-bottom: 0;
  }

  .export-jobs-heading,
  .export-job {
    flex-direction: column;
    align-items: stretch;
  }

  .export-job-actions {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
  }

  .job-error-note {
    text-align: left;
    max-width: none;
    width: 100%;
  }
}
</style>
