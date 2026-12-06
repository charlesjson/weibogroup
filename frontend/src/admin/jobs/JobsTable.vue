<script setup lang="ts">
import type { HistoryJobRow } from '../../api/jobs';
import type { HistoryJobRuntimeStatus } from '../../types';
import { ACTIVE_STATUSES, KIND_LABEL_KEY, STATUS_LABEL_KEY, fmtDuration, fmtTime } from './model';

defineProps<{
  jobs: HistoryJobRow[];
  loading: boolean;
  errorMsg: string;
  nowEpoch: number;
  actingIds: Set<number>;
}>();

const emit = defineEmits<{
  stop: [job: HistoryJobRow];
  pause: [job: HistoryJobRow];
  resume: [job: HistoryJobRow];
  retry: [job: HistoryJobRow];
}>();

function displayStatus(job: HistoryJobRow): HistoryJobRuntimeStatus {
  return job.runtimeStatus ?? job.status;
}

function displayStatusLabel(job: HistoryJobRow): string {
  if (job.runtimeStatus === 'paused' && job.status !== 'paused') return 'admin.ui.jobPausedOffline';
  return STATUS_LABEL_KEY[displayStatus(job)] ?? '';
}

function durationEnd(job: HistoryJobRow): number | undefined {
  return job.finishedAt ?? (displayStatus(job) === 'paused' ? (job.pausedAt ?? job.updatedAt) : undefined);
}
</script>

<template>
  <div class="table-wrap">
    <div v-if="loading && !jobs.length" class="table-empty">{{ $t('common.loading') }}</div>
    <div v-else-if="errorMsg" class="table-empty table-error">{{ errorMsg }}</div>
    <div v-else-if="!jobs.length" class="table-empty">{{ $t('admin.ui.jobsEmpty') }}</div>
    <table v-else class="jobs-table">
      <thead>
        <tr>
          <th>ID</th>
          <th>{{ $t('admin.ui.account') }}</th>
          <th>{{ $t('admin.ui.group') }}</th>
          <th>{{ $t('admin.ui.type') }}</th>
          <th>{{ $t('admin.ui.status') }}</th>
          <th>{{ $t('admin.ui.createdTime') }}</th>
          <th>{{ $t('admin.ui.duration') }}</th>
          <th>{{ $t('admin.ui.jobConfig') }}</th>
          <th>{{ $t('admin.ui.fetchedSaved') }}</th>
          <th>{{ $t('admin.ui.error') }}</th>
          <th>{{ $t('admin.ui.actions') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="job in jobs" :key="job.id" :class="`row-${displayStatus(job)}`">
          <td class="col-id">{{ job.id }}</td>
          <td>{{ job.accountLabel ?? job.accountId }}</td>
          <td>{{ job.groupName ?? job.groupId }}</td>
          <td>{{ KIND_LABEL_KEY[job.jobKind] ? $t(KIND_LABEL_KEY[job.jobKind]) : job.jobKind }}</td>
          <td>
            <span class="status-badge" :class="`badge-${displayStatus(job)}`">
              {{ displayStatusLabel(job) ? $t(displayStatusLabel(job)) : displayStatus(job) }}
            </span>
          </td>
          <td class="col-time">{{ fmtTime(job.createdAt) }}</td>
          <td class="col-dur">{{ fmtDuration(job.startedAt, durationEnd(job), nowEpoch) }}</td>
          <td class="col-config">
            {{
              $t(job.jobKind === 'catchup' ? 'admin.ui.catchupBatchConfig' : 'admin.ui.batchConfig', {
                count: job.requestCount,
                seconds: job.intervalSeconds,
                duration:
                  job.durationSeconds > 0
                    ? $t('admin.ui.minutes', { count: Math.ceil(job.durationSeconds / 60) })
                    : $t('admin.ui.noLimit'),
              })
            }}
          </td>
          <td class="col-count">{{ job.fetchedCount }} / {{ job.savedCount }}</td>
          <td class="col-error" :title="job.error">
            {{ job.error ? job.error.slice(0, 60) + (job.error.length > 60 ? '…' : '') : '—' }}
          </td>
          <td class="col-action">
            <div class="job-actions">
              <button
                v-if="job.status === 'queued' || job.status === 'running'"
                class="action-btn"
                :disabled="actingIds.has(job.id)"
                @click="emit('pause', job)"
              >
                {{ $t('admin.ui.pauseJob') }}
              </button>
              <button
                v-if="job.status === 'paused'"
                class="action-btn"
                :disabled="actingIds.has(job.id)"
                @click="emit('resume', job)"
              >
                {{ $t('admin.ui.resumeJob') }}
              </button>
              <button
                v-if="job.status === 'failed'"
                class="action-btn"
                :disabled="actingIds.has(job.id)"
                @click="emit('retry', job)"
              >
                {{ $t('admin.ui.retryJob') }}
              </button>
              <button
                v-if="ACTIVE_STATUSES.has(job.status) || job.status === 'paused'"
                class="stop-btn"
                :disabled="job.status === 'canceling' || actingIds.has(job.id)"
                @click="emit('stop', job)"
              >
                {{
                  job.status === 'canceling' || actingIds.has(job.id)
                    ? $t('admin.ui.stopping')
                    : $t('admin.ui.stop')
                }}
              </button>
              <span
                v-if="!ACTIVE_STATUSES.has(job.status) && job.status !== 'paused' && job.status !== 'failed'"
                >—</span
              >
            </div>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.table-wrap {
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
.table-error {
  color: var(--color-warn);
}

.jobs-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.jobs-table th {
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

.jobs-table td {
  padding: 7px 10px;
  border-bottom: 1px solid var(--color-line);
  color: var(--color-ink);
  vertical-align: middle;
}

.jobs-table tr:last-child td {
  border-bottom: none;
}
.jobs-table tr.row-failed td {
  background: color-mix(in srgb, var(--color-danger) 12%, var(--color-panel));
}
.jobs-table tr.row-running td {
  background: color-mix(in srgb, var(--color-accent) 10%, var(--color-panel));
}
.jobs-table tr.row-paused td {
  background: color-mix(in srgb, var(--color-warn) 9%, var(--color-panel));
}
.jobs-table tr.row-succeeded td {
  background: color-mix(in srgb, var(--color-ok) 7%, var(--color-panel));
}
.jobs-table tr.row-canceling td {
  background: color-mix(in srgb, var(--color-warn) 12%, var(--color-panel));
}
.jobs-table tr.row-canceled td {
  background: var(--color-panel);
}

.col-id {
  color: var(--color-muted);
  font-size: 11px;
}
.col-time {
  color: var(--color-muted);
  white-space: nowrap;
}
.col-dur {
  color: var(--color-muted);
  white-space: nowrap;
}
.col-config {
  color: var(--color-muted);
  font-size: 12px;
  white-space: nowrap;
}
.col-count {
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.col-error {
  color: var(--color-danger);
  max-width: 200px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.status-badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}

.badge-queued {
  background: var(--color-wash);
  color: var(--color-muted);
}
.badge-running {
  background: color-mix(in srgb, var(--color-accent) 18%, var(--color-panel));
  color: var(--color-accent);
}
.badge-paused {
  background: color-mix(in srgb, var(--color-warn) 18%, var(--color-panel));
  color: var(--color-warn);
}
.badge-succeeded {
  background: var(--color-ok-soft);
  color: var(--color-ok);
}
.badge-failed {
  background: color-mix(in srgb, var(--color-danger) 16%, var(--color-panel));
  color: var(--color-danger);
}
.badge-canceling {
  background: color-mix(in srgb, var(--color-warn) 18%, var(--color-panel));
  color: var(--color-warn);
}
.badge-canceled {
  background: var(--color-wash);
  color: var(--color-muted);
}

.col-action {
  white-space: nowrap;
}
.job-actions {
  display: flex;
  align-items: center;
  gap: 5px;
}
.action-btn {
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-panel);
  color: var(--color-ink);
  padding: 3px 10px;
  font-size: 12px;
}

.stop-btn {
  border: 1px solid var(--color-danger);
  border-radius: 6px;
  background: transparent;
  color: var(--color-danger);
  padding: 3px 12px;
  font-size: 12px;
  font-weight: 600;
  transition: background 120ms;
}
.stop-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--color-danger) 12%, var(--color-panel));
}
.stop-btn:disabled {
  opacity: 0.5;
}
</style>
