import { onMounted, onUnmounted } from 'vue';
import type { GroupUpdateEvent } from '../types';

export function useWebSocket(onGroupUpdated: (event: GroupUpdateEvent) => void) {
  let socket: WebSocket | null = null;
  let destroyed = false;

  function connect(): void {
    if (destroyed) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${protocol}//${window.location.host}/ws`);

    socket.addEventListener('message', (event) => {
      try {
        const payload = JSON.parse(event.data as string) as GroupUpdateEvent;
        if (payload.type === 'group-updated') onGroupUpdated(payload);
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
