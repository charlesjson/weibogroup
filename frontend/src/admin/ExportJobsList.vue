<script setup lang="ts">
import { useWebSocket } from '../composables/useWebSocket';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { downloadExportJob, listExportJobs, type ExportJob } from '../api/admin';
import type { Group } from '../types';
import { localizedError } from '../utils/api';
import { downloadBlob } from '../utils/download';
import { formatBytes, formatNumber, formatTime } from '../utils/format';

type JobFilter = 'all' | 'ready' | 'active';

const props = defineProps<{
  refreshKey: number;
  groupsByAccount?: Map<string, Group[]>;
}>();

const jobs = ref<ExportJob[]>([]);
const errorMessage = ref<string>('');
const downloadingJobId = ref<string | null>(null);
const refreshing = ref<boolean>(false);
const statusFilter = ref<JobFilter>('all');

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleRefresh(): void {
  if (document.hidden || refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    void refreshJobs();
  }, 100);
}

const liveJobs: ReturnType<typeof useWebSocket> = useWebSocket(
  (event) => {
    if (event.type === 'task-updated' && event.task === 'export') scheduleRefresh();
  },
  {
    tasks: true,
    ready: ({ isReconnect }) => {
      if (isReconnect) scheduleRefresh();
    },
  },
);

let pollTimer: ReturnType<typeof setInterval> | undefined;
let refreshGeneration: number = 0;

async function refreshJobs(): Promise<void> {
  const generation: number = ++refreshGeneration;
  refreshing.value = true;
  try {
    const result: ExportJob[] = await listExportJobs();
    if (generation !== refreshGeneration) return;
    jobs.value = result;
    errorMessage.value = '';
  } catch (error: unknown) {
    if (generation === refreshGeneration) errorMessage.value = localizedError(error);
  } finally {
    if (generation === refreshGeneration) refreshing.value = false;
  }
}

watch(
  () => props.refreshKey,
  () => {
    void refreshJobs();
  },
);

onMounted(() => {
  void refreshJobs();
  document.addEventListener('visibilitychange', scheduleRefresh);
  pollTimer = setInterval(() => {
    if (!liveJobs.value && !document.hidden) void refreshJobs();
  }, 5000);
});

onUnmounted(() => {
  document.removeEventListener('visibilitychange', scheduleRefresh);
  clearTimeout(refreshTimer);
  refreshGeneration++;
  if (pollTimer) clearInterval(pollTimer);
});

const visibleJobs = computed<ExportJob[]>(() => {
  if (statusFilter.value === 'ready') {
    return jobs.value.filter((job) => job.status === 'ready');
  }
  if (statusFilter.value === 'active') {
    return jobs.value.filter((job) => job.status === 'queued' || job.status === 'running');
  }
  return jobs.value;
});

watch(
  () => jobs.value.length,
  (len) => {
    if (len <= 3) statusFilter.value = 'all';
  },
);

function jobTime(value: number | null): string {
  return value === null ? '' : formatTime(value / 1000);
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

async function download(job: ExportJob): Promise<void> {
  downloadingJobId.value = job.id;
  errorMessage.value = '';
  try {
    const result: Awaited<ReturnType<typeof downloadExportJob>> = await downloadExportJob(job.id);
    downloadBlob(result.blob, job.filename ?? `export.${job.format}`);
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.downloadFailed');
  } finally {
    downloadingJobId.value = null;
  }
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

    <div v-if="jobs.length > 3" class="jobs-filter-bar admin-segmented" role="group">
      <button
        type="button"
        :class="{ active: statusFilter === 'all' }"
        :aria-pressed="statusFilter === 'all'"
        @click="statusFilter = 'all'"
      >
        {{ $t('admin.ui.exportJobsFilterAll') }}
      </button>
      <button
        type="button"
        :class="{ active: statusFilter === 'ready' }"
        :aria-pressed="statusFilter === 'ready'"
        @click="statusFilter = 'ready'"
      >
        {{ $t('admin.ui.exportJobsFilterReady') }}
      </button>
      <button
        type="button"
        :class="{ active: statusFilter === 'active' }"
        :aria-pressed="statusFilter === 'active'"
        @click="statusFilter = 'active'"
      >
        {{ $t('admin.ui.exportJobsFilterActive') }}
      </button>
    </div>

    <p v-if="errorMessage" class="admin-feedback error" role="alert">{{ errorMessage }}</p>

    <div v-if="!jobs.length" class="export-jobs-empty">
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
      <p class="empty-title">{{ $t('admin.ui.exportJobsEmpty') }}</p>
    </div>

    <ul v-else class="export-job-list">
      <li v-for="job in visibleJobs" :key="job.id" class="export-job" :class="`job-${job.status}`">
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

          <div v-if="job.expiresAt" class="export-job-expiry">
            {{ $t('admin.ui.exportExpires', { time: jobTime(job.expiresAt) }) }}
          </div>
        </div>

        <div class="export-job-actions">
          <span class="export-job-status" :class="`status-${job.status}`">
            <span v-if="job.status === 'running'" class="status-spinner" aria-hidden="true"></span>
            <span v-else class="status-dot" aria-hidden="true"></span>
            {{ $t(`admin.ui.exportStatus.${job.status}`) }}
          </span>
          <button
            v-if="job.status === 'ready'"
            type="button"
            class="admin-btn download-job-btn"
            :disabled="downloadingJobId === job.id"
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
          <span v-else-if="job.status === 'failed' && job.errorCode === 'NO_MESSAGES'" class="job-error-note">
            {{ $t('admin.ui.exportNoMessages') }}
          </span>
          <span v-else-if="job.status === 'failed' && job.errorCode" class="job-error-note">
            {{ $t('admin.ui.exportJobFailedCode', { code: job.errorCode }) }}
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
  padding: 6px 10px;
  font-size: 12px;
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
  max-height: 420px;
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
  transition: border-color 120ms ease;
}

.export-job:hover {
  border-color: color-mix(in srgb, var(--color-muted) 45%, var(--color-line));
}

.export-job-main {
  min-width: 0;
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
  background: color-mix(in srgb, #8b5cf6 15%, transparent);
  color: #7c3aed;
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

.export-job-actions {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 7px;
  flex-shrink: 0;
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
  min-height: 32px;
  padding: 6px 12px;
  font-size: 12px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
}

.download-job-btn:hover:not(:disabled) {
  background: var(--color-accent-h);
}

.job-error-note {
  font-size: 11px;
  color: var(--color-danger);
  text-align: right;
  max-width: 160px;
}

@keyframes job-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 520px) {
  .export-jobs-heading,
  .export-job {
    flex-direction: column;
    align-items: stretch;
  }

  .export-job-actions {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
  }

  .job-error-note {
    text-align: left;
    max-width: none;
  }
}
</style>
