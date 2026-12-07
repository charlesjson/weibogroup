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

interface WebSocketReadyInfo {
  isReconnect: boolean;
  isScopeChange: boolean;
  groupChanged: boolean;
}

interface Options {
  group?: () => { accountId: string | null; groupId: string | null };
  tasks?: boolean | (() => boolean);
  ready?: (info: WebSocketReadyInfo) => void;
}
const listeners = new Map<(event: ViewerEvent) => void, Options>();
const live = ref<boolean>(false);
let socket: WebSocket | null = null;
let timer: number | undefined;
let url: string = '';
let lastGroupKey: string = '';
let reconnectAttempt: number = 0;
let pendingHiddenReconnect: boolean = false;
let visibilityBound: boolean = false;

const BASE_RECONNECT_MS = 1500;
const MAX_RECONNECT_MS = 30_000;

function nextReconnectDelay(): number {
  const exp: number = Math.min(MAX_RECONNECT_MS, BASE_RECONNECT_MS * 2 ** reconnectAttempt);
  reconnectAttempt = Math.min(reconnectAttempt + 1, 6);
  const jitter: number = exp * 0.2 * (Math.random() * 2 - 1);
  return Math.max(500, Math.round(exp + jitter));
}

function onVisibilityChange(): void {
  if (document.hidden || !pendingHiddenReconnect || !listeners.size) return;
  pendingHiddenReconnect = false;
  reconnectAttempt = 0;
  connect('reconnect');
}

function syncVisibilityListener(): void {
  if (typeof document === 'undefined') return;
  if (listeners.size > 0 && !visibilityBound) {
    document.addEventListener('visibilitychange', onVisibilityChange);
    visibilityBound = true;
  } else if (listeners.size === 0 && visibilityBound) {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    visibilityBound = false;
    pendingHiddenReconnect = false;
  }
}

function connect(explicitReason?: 'reconnect'): void {
  syncVisibilityListener();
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
  const previousUrl: string = url;
  const nextGroupKey: string =
    params.get('accountId') && params.get('groupId')
      ? `${params.get('accountId')}:${params.get('groupId')}`
      : '';
  const groupChanged: boolean = nextGroupKey !== lastGroupKey;
  const reason: 'initial' | 'scope-change' | 'reconnect' =
    explicitReason ?? (previousUrl === '' ? 'initial' : 'scope-change');

  url = target;
  lastGroupKey = nextGroupKey;
  clearTimeout(timer);
  timer = undefined;
  pendingHiddenReconnect = false;
  if (reason !== 'reconnect') reconnectAttempt = 0;

  const previous: WebSocket | null = socket;
  socket = null;
  live.value = false;
  previous?.close();
  if (!target) return;

  if (reason === 'reconnect' && typeof document !== 'undefined' && document.hidden) {
    pendingHiddenReconnect = true;
    return;
  }

  const current: WebSocket = new WebSocket(target);
  socket = current;
  let readyCount: number = 0;
  current.onmessage = ({ data }) => {
    if (socket !== current) return;
    let event: ViewerEvent | { type?: string; live?: boolean } | null;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (event?.type === 'ready') {
      readyCount += 1;
      reconnectAttempt = 0;
      live.value = event.live === true;
      const isReconnect: boolean = reason === 'reconnect' || readyCount > 1;
      const isScopeChange: boolean = !isReconnect && reason === 'scope-change';
      const info: WebSocketReadyInfo = {
        isReconnect,
        isScopeChange,
        groupChanged: !isReconnect && groupChanged,
      };
      for (const options of listeners.values()) options.ready?.(info);
    } else if (isRealtimeEvent(event)) {
      for (const notify of listeners.keys()) notify(event);
    }
  };
  current.onclose = () => {
    if (socket !== current) return;
    socket = null;
    live.value = false;
    if (!listeners.size) return;
    if (typeof document !== 'undefined' && document.hidden) {
      pendingHiddenReconnect = true;
      return;
    }
    timer = window.setTimeout(() => connect('reconnect'), nextReconnectDelay());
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
