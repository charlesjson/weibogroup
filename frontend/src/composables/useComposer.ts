import { ref, onUnmounted } from 'vue';
import { fetchJson } from '../utils/api';
import { translate } from '../i18n';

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
    status.value = translate('viewer.sending');
    try {
      await fetchJson(`/api/v1/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content }),
      });
      value.value = '';
      status.value = translate('viewer.sent');
    } catch (error) {
      status.value = translate('viewer.sendFailed', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      sending.value = false;
      if (statusTimer !== null) clearTimeout(statusTimer);
      statusTimer = setTimeout(() => { status.value = translate('viewer.sendTo', { group: groupName }); }, 3000);
    }
  }

  return { value, sending, status, send };
}
