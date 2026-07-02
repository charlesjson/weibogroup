<script setup lang="ts">
// Orchestrator for the collection-log tab: owns filters, pagination, the live
// poll, and job cancellation; the start-backfill bar and the table live in
// ./jobs/* components.
import { ref, watch, onMounted, onUnmounted, computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Account } from '../types';
import { cancelHistoryJob, listHistoryJobs, type HistoryJobRow } from '../api/jobs';
import { ACTIVE_STATUSES, STATUS_OPTIONS } from './jobs/model';
import BackfillForm from './jobs/BackfillForm.vue';
import JobsTable from './jobs/JobsTable.vue';

defineProps<{ accounts: Account[] }>();

const filterAccountId = ref('');
const filterStatus = ref('all');
const jobs = ref<HistoryJobRow[]>([]);
const total = ref(0);
const loading = ref(false);
const errorMsg = ref('');
const page = ref(0);
const nowEpoch = ref(Math.floor(Date.now() / 1000));
const PAGE_SIZE = 50;
const { t } = useI18n({ useScope: 'global' });

const cancelingIds = ref<Set<number>>(new Set());

const hasActiveJobs = computed(() => jobs.value.some((j) => ACTIVE_STATUSES.has(j.status)));

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const data = await listHistoryJobs({
      accountId: filterAccountId.value || undefined,
      status: filterStatus.value,
      limit: PAGE_SIZE,
      offset: page.value * PAGE_SIZE,
    });
    jobs.value = data.jobs;
    total.value = data.total;
  } catch (err) {
    jobs.value = [];
    total.value = 0;
    errorMsg.value = err instanceof Error ? err.message : t('admin.ui.jobsLoadFailed');
  } finally {
    loading.value = false;
  }
}

async function stopJob(job: HistoryJobRow): Promise<void> {
  if (cancelingIds.value.has(job.id)) return;
  cancelingIds.value = new Set(cancelingIds.value).add(job.id);
  try {
    await cancelHistoryJob(job.id);
    await load();
  } catch {
    // leave the row as-is; a later refresh will reconcile
  } finally {
    const next = new Set(cancelingIds.value);
    next.delete(job.id);
    cancelingIds.value = next;
  }
}

watch([filterAccountId, filterStatus], () => { page.value = 0; load(); });

// Poll while any job is in flight so the table tracks the collector live. The
// interval self-suspends (via hasActiveJobs) once everything has settled.
let pollTimer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  load();
  pollTimer = setInterval(() => {
    nowEpoch.value = Math.floor(Date.now() / 1000);
    if (hasActiveJobs.value && !loading.value) load();
  }, 4000);
});
onUnmounted(() => { if (pollTimer) clearInterval(pollTimer); });

const totalPages = () => Math.max(1, Math.ceil(total.value / PAGE_SIZE));
</script>

<template>
  <div class="jobs-log">
    <BackfillForm :accounts="accounts" @started="load" />

    <div class="log-controls">
      <select v-model="filterAccountId" class="filter-select">
        <option value="">{{ $t('admin.ui.allAccounts') }}</option>
        <option v-for="a in accounts" :key="a.accountId" :value="a.accountId">
          {{ a.screenName ?? a.label ?? a.accountId }}
        </option>
      </select>
      <div class="status-switch">
        <button
          v-for="opt in STATUS_OPTIONS" :key="opt.value"
          :class="{ active: filterStatus === opt.value }"
          @click="filterStatus = opt.value"
        >{{ $t(opt.labelKey) }}</button>
      </div>
      <button class="refresh-btn" :disabled="loading" @click="load">{{ $t('admin.ui.refresh') }}</button>
      <span class="total-hint">{{ $t('admin.ui.totalItems', { count: total.toLocaleString() }) }}</span>
    </div>

    <JobsTable
      :jobs="jobs"
      :loading="loading"
      :error-msg="errorMsg"
      :now-epoch="nowEpoch"
      :canceling-ids="cancelingIds"
      @stop="stopJob"
    />

    <div v-if="totalPages() > 1" class="pagination">
      <button :disabled="page === 0" @click="page--; load()">{{ $t('admin.ui.previous') }}</button>
      <span>{{ page + 1 }} / {{ totalPages() }}</span>
      <button :disabled="page >= totalPages() - 1" @click="page++; load()">{{ $t('admin.ui.next') }}</button>
    </div>
  </div>
</template>

<style scoped>
.jobs-log { display: grid; gap: 14px; }

.log-controls {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.filter-select {
  border: 1px solid var(--color-line);
  border-radius: 7px; background: var(--color-panel);
  color: var(--color-ink); padding: 5px 10px; font-size: 13px;
}

.status-switch {
  display: flex;
  border: 1px solid var(--color-line);
  border-radius: 8px; overflow: hidden;
}

.status-switch button {
  border: none; background: transparent; color: var(--color-muted);
  padding: 5px 12px; font-size: 12px; font-weight: 500;
  border-right: 1px solid var(--color-line);
  transition: background 120ms, color 120ms;
}

.status-switch button:last-child { border-right: none; }
.status-switch button:hover:not(.active) { background: var(--color-wash); color: var(--color-ink); }
.status-switch button.active { background: var(--color-accent-soft); color: var(--color-accent); font-weight: 600; }

.refresh-btn {
  border: 1px solid var(--color-line); border-radius: 7px;
  background: var(--color-panel); color: var(--color-muted);
  padding: 5px 12px; font-size: 12px; transition: background 120ms;
}

.refresh-btn:hover:not(:disabled) { background: var(--color-wash); color: var(--color-ink); }
.refresh-btn:disabled { opacity: 0.5; }

.total-hint { margin-left: auto; font-size: 12px; color: var(--color-muted); }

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
  border-radius: 6px; background: var(--color-panel);
  padding: 4px 12px; font-size: 12px;
  transition: background 120ms;
}

.pagination button:hover:not(:disabled) { background: var(--color-wash); color: var(--color-ink); }
.pagination button:disabled { opacity: 0.4; }
</style>
