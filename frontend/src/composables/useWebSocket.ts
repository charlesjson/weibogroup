import { onMounted, onUnmounted, ref, watch } from 'vue';
import type { HistoryJobStatus, ViewerEvent } from '../types';

const HISTORY_JOB_STATUSES: ReadonlySet<HistoryJobStatus> = new Set<HistoryJobStatus>([
  'queued',
  'running',
  'paused',
  'succeeded',
  'failed',
  'canceling',
  'canceled',
]);

function isRealtimeEvent(value: unknown): value is ViewerEvent {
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
  if (record.type === 'task-updated') {
    return (
      (record.task === 'ai' || record.task === 'export') &&
      typeof record.id === 'string' &&
      typeof record.accountId === 'string' &&
      typeof record.groupId === 'string' &&
      typeof record.status === 'string'
    );
  }
  if (record.type === 'account-status') {
    return typeof record.accountId === 'string' && typeof record.online === 'boolean';
  }
  return false;
}

interface Options {
  group?: () => { accountId: string | null; groupId: string | null };
  tasks?: boolean | (() => boolean);
  ready?: () => void;
}
const listeners = new Map<(event: ViewerEvent) => void, Options>();
const live = ref<boolean>(false);
let socket: WebSocket | null = null;
let timer: number | undefined;
let url: string = '';

function connect(): void {
  const params: URLSearchParams = new URLSearchParams({ live: '1' });
  for (const options of listeners.values()) {
    const group: { accountId: string | null; groupId: string | null } | undefined = options.group?.();
    if (group?.accountId && group.groupId) {
      params.set('accountId', group.accountId);
      params.set('groupId', group.groupId);
    }
    if (typeof options.tasks === 'function' ? options.tasks() : options.tasks) params.set('jobs', '1');
  }
  const target: string = listeners.size
    ? `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws?${params}`
    : '';
  if (target === url && socket) return;
  url = target;
  clearTimeout(timer);
  const previous: WebSocket | null = socket;
  socket = null;
  live.value = false;
  previous?.close();
  if (!target) return;
  const current: WebSocket = new WebSocket(target);
  socket = current;
  current.onmessage = ({ data }) => {
    if (socket !== current) return;
    let event: ViewerEvent | { type?: string; live?: boolean } | null;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (event?.type === 'ready') {
      live.value = event.live === true;
      for (const options of listeners.values()) options.ready?.();
    } else if (isRealtimeEvent(event)) {
      for (const notify of listeners.keys()) notify(event);
    }
  };
  current.onclose = () => {
    if (socket !== current) return;
    socket = null;
    live.value = false;
    timer = window.setTimeout(connect, 3000);
  };
}

let scheduled: boolean = false;
function scheduleConnect() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    connect();
  });
}

export function useWebSocket(onEvent: (event: ViewerEvent) => void, options: Options = {}) {
  onMounted(() => {
    listeners.set(onEvent, options);
    scheduleConnect();
  });
  if (options.group)
    watch(options.group, () => {
      if (listeners.has(onEvent)) scheduleConnect();
    });
  if (typeof options.tasks === 'function')
    watch(options.tasks, () => {
      if (listeners.has(onEvent)) scheduleConnect();
    });
  onUnmounted(() => {
    listeners.delete(onEvent);
    scheduleConnect();
  });
  return live;
}
