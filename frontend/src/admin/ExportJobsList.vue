<script setup lang="ts">
import { useWebSocket } from '../composables/useWebSocket';
import { onMounted, onUnmounted, ref, watch } from 'vue';
import { downloadExportJob, listExportJobs, type ExportJob } from '../api/admin';
import { localizedError } from '../utils/api';
import { downloadBlob } from '../utils/download';
import { formatTime } from '../utils/format';

const props = defineProps<{ refreshKey: number }>();
const jobs = ref<ExportJob[]>([]);
const errorMessage = ref<string>('');
const downloadingJobId = ref<string | null>(null);
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleRefresh() {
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
  { tasks: true, ready: scheduleRefresh },
);
let pollTimer: ReturnType<typeof setInterval> | undefined;
let refreshGeneration: number = 0;

async function refreshJobs(): Promise<void> {
  const generation: number = ++refreshGeneration;
  try {
    const result: ExportJob[] = await listExportJobs();
    if (generation !== refreshGeneration) return;
    jobs.value = result;
    errorMessage.value = '';
  } catch (error: unknown) {
    if (generation === refreshGeneration) errorMessage.value = localizedError(error);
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

function jobTime(value: number | null): string {
  return value === null ? '' : formatTime(value / 1000);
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
        <h3 id="export-jobs-heading" class="export-jobs-title">{{ $t('admin.ui.exportJobsTitle') }}</h3>
        <p class="export-jobs-description">{{ $t('admin.ui.exportJobsHint') }}</p>
      </div>
      <button type="button" class="admin-btn secondary-btn" @click="refreshJobs">
        {{ $t('admin.ui.exportRefresh') }}
      </button>
    </header>
    <p v-if="errorMessage" class="admin-feedback error" role="alert">{{ errorMessage }}</p>
    <p v-if="!jobs.length" class="export-jobs-description">{{ $t('admin.ui.exportJobsEmpty') }}</p>
    <ul v-else class="export-job-list">
      <li v-for="job in jobs" :key="job.id" class="export-job">
        <div>
          <strong>{{ job.filename || `${job.groupId} · ${job.format.toUpperCase()}` }}</strong>
          <div class="export-jobs-description">
            {{ jobTime(job.createdAt) }} ·
            {{ job.kind === 'user' ? $t('admin.ui.userExportTitle') : $t('admin.ui.exportMessages') }}
          </div>
          <div v-if="job.expiresAt" class="export-jobs-description">
            {{ $t('admin.ui.exportExpires', { time: jobTime(job.expiresAt) }) }}
          </div>
        </div>
        <div class="export-job-actions">
          <span class="export-job-status">{{ $t(`admin.ui.exportStatus.${job.status}`) }}</span>
          <button
            v-if="job.status === 'ready'"
            type="button"
            class="admin-btn secondary-btn"
            :disabled="downloadingJobId === job.id"
            @click="download(job)"
          >
            {{
              downloadingJobId === job.id ? $t('admin.ui.exportDownloading') : $t('admin.ui.exportDownload')
            }}
          </button>
          <span v-else-if="job.errorCode === 'NO_MESSAGES'" class="export-jobs-description">{{
            $t('admin.ui.exportNoMessages')
          }}</span>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.export-jobs-panel {
  max-width: none;
}
.export-jobs-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 18px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--color-line);
}
.export-jobs-copy {
  min-width: 0;
}
.export-jobs-title {
  font-weight: 700;
  font-size: 15px;
}
.export-jobs-description {
  margin-top: 4px;
  color: var(--color-muted);
  font-size: 12px;
  line-height: 1.45;
}
.export-job-list {
  list-style: none;
  margin: 0;
  padding: 0 4px 0 0;
  display: grid;
  gap: 8px;
  max-height: 420px;
  overflow-y: auto;
}
.export-job {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 12px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
}
.export-job strong {
  overflow-wrap: anywhere;
}
.export-job-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.export-job-status {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  padding: 6px 9px;
  border-radius: 999px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}
@media (max-width: 520px) {
  .export-jobs-heading,
  .export-job {
    flex-wrap: wrap;
  }
}
</style>
