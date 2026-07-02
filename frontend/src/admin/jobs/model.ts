// Labels + formatters shared by the history-jobs admin components.

export const STATUS_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'queued', label: '排队中' },
  { value: 'running', label: '运行中' },
  { value: 'succeeded', label: '已完成' },
  { value: 'failed', label: '失败' },
  { value: 'canceled', label: '已停止' },
];

export const KIND_LABEL: Record<string, string> = {
  manual: '手动',
  backfill: '历史回溯',
  catchup: '补抓',
  realtime: '实时',
};

export const STATUS_LABEL: Record<string, string> = {
  queued: '排队中',
  running: '运行中',
  canceling: '停止中',
  canceled: '已停止',
  succeeded: '已完成',
  failed: '失败',
};

// Statuses that are still in flight — used to enable the stop button and drive the
// live auto-refresh so the table reflects the collector's progress without a reload.
export const ACTIVE_STATUSES = new Set(['queued', 'running', 'canceling']);

export function fmtTime(ts: number | undefined | null): string {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtDuration(start: number | undefined, end: number | undefined, nowEpoch: number): string {
  if (!start) return '—';
  const s = Math.max(0, (end ?? nowEpoch) - start);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60}s`;
  return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
}
