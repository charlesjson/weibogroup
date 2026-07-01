<script setup lang="ts">
import { ref, watch, onMounted, onUnmounted, computed } from 'vue';
import { fetchJson } from '../utils/api';
import type { Account, Group } from '../types';

const props = defineProps<{ accounts: Account[] }>();

interface JobRow {
  id: number;
  accountId: string;
  accountLabel?: string;
  groupId: string;
  groupName?: string;
  status: string;
  jobKind: string;
  requestCount: number;
  intervalSeconds: number;
  durationSeconds: number;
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
const nowEpoch = ref(Math.floor(Date.now() / 1000));
const PAGE_SIZE = 50;

const STATUS_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'queued', label: '排队中' },
  { value: 'running', label: '运行中' },
  { value: 'succeeded', label: '已完成' },
  { value: 'failed', label: '失败' },
  { value: 'canceled', label: '已停止' },
];

const KIND_LABEL: Record<string, string> = {
  manual: '手动',
  backfill: '历史回溯',
  catchup: '补抓',
  realtime: '实时',
};

const STATUS_LABEL: Record<string, string> = {
  queued: '排队中',
  running: '运行中',
  canceling: '停止中',
  canceled: '已停止',
  succeeded: '已完成',
  failed: '失败',
};

// Statuses that are still in flight — used to enable the stop button and drive the
// live auto-refresh so the table reflects the collector's progress without a reload.
const ACTIVE_STATUSES = new Set(['queued', 'running', 'canceling']);

// ── Start a backfill ──────────────────────────────────────────────────────────
const startAccountId = ref('');
const startGroupId = ref('');
const startGroups = ref<Group[]>([]);
const startBusy = ref(false);
const startMsg = ref('');
const startRequestCount = ref(20);
const startIntervalSeconds = ref(6);
const startDurationMinutes = ref(0);

const startConfigValid = computed(() => (
  Number.isInteger(startRequestCount.value)
  && startRequestCount.value >= 1
  && startRequestCount.value <= 100
  && Number.isInteger(startIntervalSeconds.value)
  && startIntervalSeconds.value >= 1
  && startIntervalSeconds.value <= 3600
  && Number.isInteger(startDurationMinutes.value)
  && startDurationMinutes.value >= 0
  && startDurationMinutes.value <= 10080
));

async function loadStartGroups(): Promise<void> {
  startGroupId.value = '';
  startGroups.value = [];
  if (!startAccountId.value) return;
  try {
    const data = await fetchJson<{ groups: Group[] }>(
      `/api/accounts/${encodeURIComponent(startAccountId.value)}/groups`,
    );
    startGroups.value = (data.groups ?? []).filter((g) => g.tracked ?? true);
  } catch {
    startGroups.value = [];
  }
}

watch(startAccountId, loadStartGroups);

async function startBackfill(): Promise<void> {
  if (!startAccountId.value || !startGroupId.value || !startConfigValid.value || startBusy.value) return;
  startBusy.value = true;
  startMsg.value = '';
  try {
    await fetchJson('/api/history/jobs/backfill', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        accountId: startAccountId.value,
        groupId: startGroupId.value,
        count: startRequestCount.value,
        intervalSeconds: startIntervalSeconds.value,
        durationMinutes: startDurationMinutes.value,
      }),
    });
    startMsg.value = '已开始抓取历史';
    await load();
  } catch (err) {
    startMsg.value = err instanceof Error ? err.message : '启动失败';
  } finally {
    startBusy.value = false;
  }
}

const cancelingIds = ref<Set<number>>(new Set());

async function stopJob(job: JobRow): Promise<void> {
  if (cancelingIds.value.has(job.id)) return;
  cancelingIds.value = new Set(cancelingIds.value).add(job.id);
  try {
    await fetchJson(`/api/history/jobs/${job.id}/cancel`, { method: 'POST' });
    await load();
  } catch {
    // leave the row as-is; a later refresh will reconcile
  } finally {
    const next = new Set(cancelingIds.value);
    next.delete(job.id);
    cancelingIds.value = next;
  }
}

const hasActiveJobs = computed(() => jobs.value.some((j) => ACTIVE_STATUSES.has(j.status)));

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

function fmtTime(ts: number | undefined | null): string {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtDuration(start: number | undefined, end: number | undefined): string {
  if (!start) return '—';
  const s = Math.max(0, (end ?? nowEpoch.value) - start);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60}s`;
  return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
}

const totalPages = () => Math.max(1, Math.ceil(total.value / PAGE_SIZE));
</script>

<template>
  <div class="jobs-log">
    <div class="start-bar">
      <span class="start-label">抓取历史</span>
      <select v-model="startAccountId" class="filter-select">
        <option value="">选择账号…</option>
        <option v-for="a in accounts" :key="a.accountId" :value="a.accountId">
          {{ a.screenName ?? a.label ?? a.accountId }}
        </option>
      </select>
      <select v-model="startGroupId" class="filter-select" :disabled="!startAccountId">
        <option value="">选择群组…</option>
        <option v-for="g in startGroups" :key="g.groupId" :value="g.groupId">
          {{ g.name ?? g.groupId }}
        </option>
      </select>
      <label class="config-field">
        <span>每批条数</span>
        <input v-model.number="startRequestCount" class="config-input" type="number" min="1" max="100">
      </label>
      <label class="config-field">
        <span>间隔（秒）</span>
        <input v-model.number="startIntervalSeconds" class="config-input" type="number" min="1" max="3600">
      </label>
      <label class="config-field">
        <span>持续（分钟，0 不限）</span>
        <input v-model.number="startDurationMinutes" class="config-input config-input-wide" type="number" min="0" max="10080">
      </label>
      <button
        class="start-btn"
        :disabled="!startAccountId || !startGroupId || !startConfigValid || startBusy"
        @click="startBackfill"
      >{{ startBusy ? '启动中…' : '开始抓取历史' }}</button>
      <span v-if="startMsg" class="start-msg">{{ startMsg }}</span>
    </div>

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
            <th>任务配置</th>
            <th>抓取 / 保存</th>
            <th>报错</th>
            <th>操作</th>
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
                {{ STATUS_LABEL[job.status] ?? job.status }}
              </span>
            </td>
            <td class="col-time">{{ fmtTime(job.createdAt) }}</td>
            <td class="col-dur">{{ fmtDuration(job.startedAt, job.finishedAt) }}</td>
            <td class="col-config">
              {{ job.requestCount }}条 / {{ job.intervalSeconds }}秒 /
              {{ job.durationSeconds > 0 ? `${Math.ceil(job.durationSeconds / 60)}分钟` : '不限时' }}
            </td>
            <td class="col-count">{{ job.fetchedCount }} / {{ job.savedCount }}</td>
            <td class="col-error" :title="job.error">{{ job.error ? job.error.slice(0, 60) + (job.error.length > 60 ? '…' : '') : '—' }}</td>
            <td class="col-action">
              <button
                v-if="ACTIVE_STATUSES.has(job.status)"
                class="stop-btn"
                :disabled="job.status === 'canceling' || cancelingIds.has(job.id)"
                @click="stopJob(job)"
              >{{ job.status === 'canceling' || cancelingIds.has(job.id) ? '停止中…' : '停止' }}</button>
              <span v-else>—</span>
            </td>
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

.start-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 12px 14px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-wash);
}

.start-label { font-size: 13px; font-weight: 600; color: var(--color-ink); }

.config-field {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--color-muted);
  font-size: 12px;
  white-space: nowrap;
}

.config-input {
  width: 64px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-panel);
  color: var(--color-ink);
  padding: 5px 7px;
  font-size: 13px;
}
.config-input-wide { width: 78px; }

.start-btn {
  border: 1px solid var(--color-accent);
  border-radius: 7px;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  padding: 5px 14px; font-size: 13px; font-weight: 600;
  transition: background 120ms;
}
.start-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--color-accent) 20%, var(--color-panel)); }
.start-btn:disabled { opacity: 0.5; }

.start-msg { font-size: 12px; color: var(--color-muted); }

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
.jobs-table tr.row-canceling td { background: color-mix(in srgb, var(--color-warn, #b8860b) 12%, var(--color-panel)); }
.jobs-table tr.row-canceled td { background: var(--color-panel); }

.col-id { color: var(--color-muted); font-size: 11px; }
.col-time { color: var(--color-muted); white-space: nowrap; }
.col-dur { color: var(--color-muted); white-space: nowrap; }
.col-config { color: var(--color-muted); font-size: 12px; white-space: nowrap; }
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
.badge-canceling { background: color-mix(in srgb, var(--color-warn, #b8860b) 18%, var(--color-panel)); color: var(--color-warn, #b8860b); }
.badge-canceled { background: var(--color-wash); color: var(--color-muted); }

.col-action { white-space: nowrap; }

.stop-btn {
  border: 1px solid var(--color-danger);
  border-radius: 6px;
  background: transparent;
  color: var(--color-danger);
  padding: 3px 12px; font-size: 12px; font-weight: 600;
  transition: background 120ms;
}
.stop-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--color-danger) 12%, var(--color-panel)); }
.stop-btn:disabled { opacity: 0.5; }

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
