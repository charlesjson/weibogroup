<script setup lang="ts">
import { ref, watch, onMounted } from 'vue';
import { fetchJson } from '../utils/api';
import type { Account } from '../types';

const props = defineProps<{ accounts: Account[] }>();

interface JobRow {
  id: number;
  accountId: string;
  accountLabel?: string;
  groupId: string;
  groupName?: string;
  status: string;
  jobKind: string;
  fetchedCount: number;
  savedCount: number;
  exhausted: boolean;
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
}

const filterAccountId = ref('');
const filterStatus = ref('all');
const jobs = ref<JobRow[]>([]);
const total = ref(0);
const loading = ref(false);
const errorMsg = ref('');
const page = ref(0);
const PAGE_SIZE = 50;

const STATUS_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'queued', label: '排队中' },
  { value: 'running', label: '运行中' },
  { value: 'succeeded', label: '已完成' },
  { value: 'failed', label: '失败' },
];

const KIND_LABEL: Record<string, string> = {
  manual: '手动',
  catchup: '补抓',
  realtime: '实时',
};

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const params = new URLSearchParams({
      limit: String(PAGE_SIZE),
      offset: String(page.value * PAGE_SIZE),
    });
    if (filterAccountId.value) params.set('accountId', filterAccountId.value);
    if (filterStatus.value !== 'all') params.set('status', filterStatus.value);
    const data = await fetchJson<{ jobs: JobRow[]; total: number }>(`/api/admin/history-jobs?${params}`);
    jobs.value = data.jobs ?? [];
    total.value = data.total ?? 0;
  } catch (err) {
    jobs.value = [];
    total.value = 0;
    errorMsg.value = err instanceof Error ? err.message : '加载任务记录失败';
  } finally {
    loading.value = false;
  }
}

watch([filterAccountId, filterStatus], () => { page.value = 0; load(); });
onMounted(load);

function fmtTime(ts: number | undefined | null): string {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtDuration(start: number | undefined, end: number | undefined): string {
  if (!start || !end) return '—';
  const s = end - start;
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60}s`;
  return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
}

const totalPages = () => Math.max(1, Math.ceil(total.value / PAGE_SIZE));
</script>

<template>
  <div class="jobs-log">
    <div class="log-controls">
      <select v-model="filterAccountId" class="filter-select">
        <option value="">全部账号</option>
        <option v-for="a in accounts" :key="a.accountId" :value="a.accountId">
          {{ a.screenName ?? a.label ?? a.accountId }}
        </option>
      </select>
      <div class="status-switch">
        <button
          v-for="opt in STATUS_OPTIONS" :key="opt.value"
          :class="{ active: filterStatus === opt.value }"
          @click="filterStatus = opt.value"
        >{{ opt.label }}</button>
      </div>
      <button class="refresh-btn" :disabled="loading" @click="load">刷新</button>
      <span class="total-hint">共 {{ total.toLocaleString() }} 条</span>
    </div>

    <div class="table-wrap">
      <div v-if="loading && !jobs.length" class="table-empty">加载中…</div>
      <div v-else-if="errorMsg" class="table-empty table-error">{{ errorMsg }}</div>
      <div v-else-if="!jobs.length" class="table-empty">暂无任务记录</div>
      <table v-else class="jobs-table">
        <thead>
          <tr>
            <th>ID</th>
            <th>账号</th>
            <th>群组</th>
            <th>类型</th>
            <th>状态</th>
            <th>创建时间</th>
            <th>耗时</th>
            <th>抓取 / 保存</th>
            <th>报错</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="job in jobs" :key="job.id" :class="`row-${job.status}`">
            <td class="col-id">{{ job.id }}</td>
            <td>{{ job.accountLabel ?? job.accountId }}</td>
            <td>{{ job.groupName ?? job.groupId }}</td>
            <td>{{ KIND_LABEL[job.jobKind] ?? job.jobKind }}</td>
            <td>
              <span class="status-badge" :class="`badge-${job.status}`">
                {{ job.status === 'succeeded' ? '已完成' : job.status === 'failed' ? '失败' : job.status === 'running' ? '运行中' : '排队中' }}
              </span>
            </td>
            <td class="col-time">{{ fmtTime(job.createdAt) }}</td>
            <td class="col-dur">{{ fmtDuration(job.startedAt, job.finishedAt) }}</td>
            <td class="col-count">{{ job.fetchedCount }} / {{ job.savedCount }}</td>
            <td class="col-error" :title="job.error">{{ job.error ? job.error.slice(0, 60) + (job.error.length > 60 ? '…' : '') : '—' }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="totalPages() > 1" class="pagination">
      <button :disabled="page === 0" @click="page--; load()">上一页</button>
      <span>{{ page + 1 }} / {{ totalPages() }}</span>
      <button :disabled="page >= totalPages() - 1" @click="page++; load()">下一页</button>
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

.table-wrap {
  overflow-x: auto;
  border: 1px solid var(--color-line);
  border-radius: 10px;
}

.table-empty {
  padding: 40px;
  text-align: center;
  color: var(--color-muted);
  font-size: 13px;
}
.table-error { color: var(--color-warn); }

.jobs-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.jobs-table th {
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

.jobs-table tr:last-child td { border-bottom: none; }
.jobs-table tr.row-failed td { background: color-mix(in srgb, var(--color-danger) 12%, var(--color-panel)); }
.jobs-table tr.row-running td { background: color-mix(in srgb, var(--color-accent) 10%, var(--color-panel)); }
.jobs-table tr.row-succeeded td { background: color-mix(in srgb, var(--color-accent) 7%, var(--color-panel)); }

.col-id { color: var(--color-muted); font-size: 11px; }
.col-time { color: var(--color-muted); white-space: nowrap; }
.col-dur { color: var(--color-muted); white-space: nowrap; }
.col-count { font-variant-numeric: tabular-nums; white-space: nowrap; }
.col-error { color: var(--color-danger); max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.status-badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}

.badge-queued { background: var(--color-wash); color: var(--color-muted); }
.badge-running { background: color-mix(in srgb, var(--color-accent) 18%, var(--color-panel)); color: var(--color-accent); }
.badge-succeeded { background: var(--color-accent-soft); color: var(--color-accent); }
.badge-failed { background: color-mix(in srgb, var(--color-danger) 16%, var(--color-panel)); color: var(--color-danger); }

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
