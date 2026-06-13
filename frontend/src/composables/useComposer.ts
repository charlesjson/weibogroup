import { ref, onUnmounted } from 'vue';
import { fetchJson } from '../utils/api';

export function useComposer() {
  const value = ref('');
  const sending = ref(false);
  const status = ref('');
  let statusTimer: ReturnType<typeof setTimeout> | null = null;

  onUnmounted(() => {
    if (statusTimer !== null) clearTimeout(statusTimer);
  });

  async function send(accountId: string, groupId: string, groupName: string): Promise<void> {
    const content = value.value.trim();
    if (!content || sending.value) return;
    sending.value = true;
    status.value = '发送中...';
    try {
      await fetchJson('/api/messages/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accountId, groupId, content }),
      });
      value.value = '';
      status.value = '已发送';
    } catch (error) {
      status.value = `发送失败：${error instanceof Error ? error.message : String(error)}`;
    } finally {
      sending.value = false;
      if (statusTimer !== null) clearTimeout(statusTimer);
      statusTimer = setTimeout(() => { if (status.value === '已发送') status.value = `发送到 ${groupName}`; }, 3000);
    }
  }

  return { value, sending, status, send };
}
