<script setup lang="ts">
import { useWebSocket } from '../composables/useWebSocket';
// Orchestrator for the collection-log tab: owns filters, pagination, the live
// poll, and job cancellation; the start-backfill bar and the table live in
// ./jobs/* components.
import { ref, watch, onMounted, onUnmounted, computed } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import type { Account } from '../types';
import {
  cancelHistoryJob,
  listHistoryJobs,
  pauseHistoryJob,
  resumeHistoryJob,
  retryHistoryJob,
  type HistoryJobRow,
} from '../api/jobs';
import { ACTIVE_STATUSES, STATUS_OPTIONS } from './jobs/model';
import BackfillForm from './jobs/BackfillForm.vue';
import JobsTable from './jobs/JobsTable.vue';
import { formatNumber } from '../utils/format';
import { localizedError } from '../utils/api';

defineProps<{ accounts: Account[] }>();

const filterAccountId = ref<string>('');
const filterStatus = ref<string>('all');
const jobs = ref<HistoryJobRow[]>([]);
const total = ref<number>(0);
const loading = ref<boolean>(false);
const errorMsg = ref<string>('');
const page = ref<number>(0);
const nowEpoch = ref<number>(Math.floor(Date.now() / 1000));
const PAGE_SIZE = 50 satisfies number;
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const actingIds = ref<Set<number>>(new Set());
let loadRevision: number = 0;

const hasActiveJobs = computed<boolean>(() => jobs.value.some((j) => ACTIVE_STATUSES.has(j.status)));

async function load(): Promise<void> {
  const revision: number = ++loadRevision;
  loading.value = true;
  errorMsg.value = '';
  try {
    const data: Awaited<ReturnType<typeof listHistoryJobs>> = await listHistoryJobs({
      accountId: filterAccountId.value || undefined,
      status: filterStatus.value,
      limit: PAGE_SIZE,
      offset: page.value * PAGE_SIZE,
    });
    if (revision !== loadRevision) return;
    jobs.value = data.jobs;
    total.value = data.total;
  } catch (err: unknown) {
    if (revision !== loadRevision) return;
    jobs.value = [];
    total.value = 0;
    errorMsg.value = localizedError(err, 'admin.ui.jobsLoadFailed');
  } finally {
    if (revision === loadRevision) loading.value = false;
  }
}

async function stopJob(job: HistoryJobRow): Promise<void> {
  await runJobAction(job, cancelHistoryJob);
}

async function runJobAction(job: HistoryJobRow, action: (id: number) => Promise<void>): Promise<void> {
  if (actingIds.value.has(job.id)) return;
  actingIds.value = new Set(actingIds.value).add(job.id);
  try {
    await action(job.id);
    await load();
  } catch (error: unknown) {
    errorMsg.value = localizedError(error, 'admin.ui.jobActionFailed');
  } finally {
    const next: Set<number> = new Set(actingIds.value);
    next.delete(job.id);
    actingIds.value = next;
  }
}

async function pauseJob(job: HistoryJobRow): Promise<void> {
  await runJobAction(job, pauseHistoryJob);
}
async function resumeJob(job: HistoryJobRow): Promise<void> {
  await runJobAction(job, resumeHistoryJob);
}
async function retryJob(job: HistoryJobRow): Promise<void> {
  await runJobAction(job, retryHistoryJob);
}

watch([filterAccountId, filterStatus], () => {
  page.value = 0;
  void load();
});

// Poll while any job is in flight so the table tracks the collector live. The
// interval self-suspends (via hasActiveJobs) once everything has settled.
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
    if (
      event.type !== 'history-job-updated' ||
      (filterAccountId.value && event.accountId !== filterAccountId.value)
    )
      return;
    const row: (typeof jobs.value)[number] | undefined = jobs.value.find((job) => job.id === event.id);
    if (!row || row.status !== event.status) {
      scheduleRefresh();
      return;
    }
    row.fetchedCount = event.fetchedCount ?? row.fetchedCount;
    row.savedCount = event.savedCount ?? row.savedCount;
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
    if (document.hidden || !hasActiveJobs.value) return;
    nowEpoch.value = Math.floor(Date.now() / 1000);
    if (!liveJobs.value && !loading.value) void load();
  }, 4000);
});
onUnmounted(() => {
  clearTimeout(refreshTimer);
  loadRevision += 1;
  document.removeEventListener('visibilitychange', onVisibilityChange);
  if (pollTimer) clearInterval(pollTimer);
});

const totalPages = (): number => Math.max(1, Math.ceil(total.value / PAGE_SIZE));
</script>

<template>
  <div class="jobs-log">
    <BackfillForm :accounts="accounts" @started="load" />

    <div class="log-controls admin-form-card">
      <label class="admin-field account-filter">
        <span class="admin-field-label">{{ $t('admin.ui.accountSection') }}</span>
        <select v-model="filterAccountId" class="filter-select admin-control">
          <option value="">{{ $t('admin.ui.allAccounts') }}</option>
          <option v-for="a in accounts" :key="a.accountId" :value="a.accountId">
            {{ a.screenName ?? a.label ?? a.accountId }}
          </option>
        </select>
      </label>
      <fieldset class="admin-fieldset status-field">
        <legend>{{ $t('admin.ui.status') }}</legend>
        <div class="status-switch admin-segmented">
          <button
            v-for="opt in STATUS_OPTIONS"
            :key="opt.value"
            type="button"
            :class="{ active: filterStatus === opt.value }"
            :aria-pressed="filterStatus === opt.value"
            @click="filterStatus = opt.value"
          >
            {{ $t(opt.labelKey) }}
          </button>
        </div>
      </fieldset>
      <button type="button" class="refresh-btn admin-btn secondary" :disabled="loading" @click="load">
        {{ $t('admin.ui.refresh') }}
      </button>
      <span class="total-hint">{{ $t('admin.ui.totalItems', { count: formatNumber(total) }) }}</span>
    </div>

    <JobsTable
      :jobs="jobs"
      :loading="loading"
      :error-msg="errorMsg"
      :now-epoch="nowEpoch"
      :acting-ids="actingIds"
      @stop="stopJob"
      @pause="pauseJob"
      @resume="resumeJob"
      @retry="retryJob"
    />

    <div v-if="totalPages() > 1" class="pagination">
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
      <span>{{ page + 1 }} / {{ totalPages() }}</span>
      <button
        type="button"
        :disabled="page >= totalPages() - 1"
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
.jobs-log {
  display: grid;
  gap: 14px;
}

.log-controls {
  display: grid;
  grid-template-columns: minmax(180px, 0.8fr) minmax(420px, 2fr) auto auto;
  align-items: end;
  gap: 10px;
}

.status-switch {
  width: 100%;
}

.refresh-btn {
  white-space: nowrap;
}

.total-hint {
  align-self: center;
  font-size: 12px;
  color: var(--color-muted);
  white-space: nowrap;
}

.pagination {
  display: flex;
  align-items: center;
  gap: 12px;
  justify-content: center;
  font-size: 13px;
  color: var(--color-muted);
}

.pagination button {
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-panel);
  padding: 4px 12px;
  font-size: 12px;
  transition: background 120ms;
}

.pagination button:hover:not(:disabled) {
  background: var(--color-wash);
  color: var(--color-ink);
}
.pagination button:disabled {
  opacity: 0.4;
}

@media (max-width: 1180px) {
  .log-controls {
    grid-template-columns: 1fr auto auto;
  }
  .status-field {
    grid-column: 1 / -1;
    grid-row: 2;
  }
  .refresh-btn {
    grid-column: 2;
    grid-row: 1;
  }
  .total-hint {
    grid-column: 3;
    grid-row: 1;
    justify-self: end;
  }
}

@media (max-width: 720px) {
  .log-controls {
    grid-template-columns: 1fr;
  }
  .account-filter,
  .status-field,
  .refresh-btn,
  .total-hint {
    grid-column: auto;
    grid-row: auto;
  }
  .status-switch {
    overflow-x: auto;
  }
  .total-hint {
    justify-self: start;
  }
}
</style>
