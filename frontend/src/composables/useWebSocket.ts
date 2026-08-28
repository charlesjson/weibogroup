import { onMounted, onUnmounted } from 'vue';
import type { RealtimeEvent } from '../types';

export function useWebSocket(onEvent: (event: RealtimeEvent) => void): void {
  let socket: WebSocket | null = null;
  let destroyed = false;

  function connect(): void {
    if (destroyed) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${protocol}//${window.location.host}/ws`);

    socket.addEventListener('message', (event: MessageEvent<unknown>) => {
      try {
        const payload: RealtimeEvent = JSON.parse(String(event.data)) as RealtimeEvent;
        if (
          payload.type === 'group-updated' ||
          payload.type === 'history-job-updated' ||
          payload.type === 'account-status'
        ) onEvent(payload);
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
