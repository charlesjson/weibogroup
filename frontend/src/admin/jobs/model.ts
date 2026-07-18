// Labels + formatters shared by the history-jobs admin components.
import type { HistoryJobRuntimeStatus, HistoryJobStatus } from '../../types';

export const STATUS_OPTIONS = [
  { value: 'all', labelKey: 'admin.ui.jobAll' },
  { value: 'queued', labelKey: 'admin.ui.jobQueued' },
  { value: 'running', labelKey: 'admin.ui.jobRunning' },
  { value: 'paused', labelKey: 'admin.ui.jobPausedManual' },
  { value: 'succeeded', labelKey: 'admin.ui.jobSucceeded' },
  { value: 'failed', labelKey: 'admin.ui.jobFailed' },
  { value: 'canceled', labelKey: 'admin.ui.jobCanceled' },
];

export const KIND_LABEL_KEY: Record<string, string> = {
  manual: 'admin.ui.jobManual', backfill: 'admin.ui.jobBackfill', catchup: 'admin.ui.jobCatchup', realtime: 'admin.ui.jobRealtime',
  'initial-backfill': 'admin.ui.jobInitialBackfill', 'profile-sync': 'admin.ui.jobProfileSync',
};

export const STATUS_LABEL_KEY: Record<HistoryJobRuntimeStatus, string> = {
  queued: 'admin.ui.jobQueued', running: 'admin.ui.jobRunning', paused: 'admin.ui.jobPaused', canceling: 'admin.ui.jobCanceling', canceled: 'admin.ui.jobCanceled', succeeded: 'admin.ui.jobSucceeded', failed: 'admin.ui.jobFailed',
};

// Statuses that are still in flight — used to enable the stop button and drive the
// live auto-refresh so the table reflects the collector's progress without a reload.
export const ACTIVE_STATUSES = new Set<HistoryJobStatus>(['queued', 'running', 'canceling']);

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
