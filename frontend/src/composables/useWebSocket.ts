import { onMounted, onUnmounted } from 'vue';
import type { HistoryJobStatus, RealtimeEvent } from '../types';

const HISTORY_JOB_STATUSES: ReadonlySet<HistoryJobStatus> = new Set<HistoryJobStatus>([
  'queued',
  'running',
  'paused',
  'succeeded',
  'failed',
  'canceling',
  'canceled',
]);

function isRealtimeEvent(value: unknown): value is RealtimeEvent {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record: Record<string, unknown> = value as Record<string, unknown>;
  if (record.type === 'group-updated') {
    return typeof record.accountId === 'string' && typeof record.groupId === 'string';
  }
  if (record.type === 'history-job-updated') {
    return (
      Number.isInteger(record.id) &&
      typeof record.accountId === 'string' &&
      typeof record.groupId === 'string' &&
      typeof record.status === 'string' &&
      HISTORY_JOB_STATUSES.has(record.status as HistoryJobStatus)
    );
  }
  if (record.type === 'account-status') {
    return typeof record.accountId === 'string' && typeof record.online === 'boolean';
  }
  return false;
}

export function useWebSocket(onEvent: (event: RealtimeEvent) => void): void {
  let socket: WebSocket | null = null;
  let destroyed = false;

  function connect(): void {
    if (destroyed) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${protocol}//${window.location.host}/ws`);

    socket.addEventListener('message', (event: MessageEvent<unknown>) => {
      try {
        const rawPayload: unknown = JSON.parse(String(event.data));
        if (isRealtimeEvent(rawPayload)) onEvent(rawPayload);
      } catch {
        // ignore malformed frames
      }
    });

    socket.addEventListener('close', () => {
      if (!destroyed) window.setTimeout(connect, 3000);
    });
  }

  onMounted(connect);
  onUnmounted(() => {
    destroyed = true;
    socket?.close();
  });
}
