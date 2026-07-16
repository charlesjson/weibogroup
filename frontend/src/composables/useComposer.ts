import { ref, onUnmounted } from 'vue';
import { fetchJson } from '../utils/api';
import { translate } from '../i18n';
import { MAX_MESSAGE_CONTENT_LENGTH } from '../types';

export function useComposer() {
  const value = ref('');
  const sending = ref(false);
  const status = ref('');
  let statusTimer: ReturnType<typeof setTimeout> | null = null;

  onUnmounted(() => {
    if (statusTimer !== null) clearTimeout(statusTimer);
  });

  async function send(accountId: string, groupId: string, groupName: string, outgoingContent = value.value): Promise<boolean> {
    const content = outgoingContent;
    if (!content.trim() || sending.value) return false;
    if (content.length > MAX_MESSAGE_CONTENT_LENGTH) {
      status.value = translate('viewer.messageTooLong', { max: MAX_MESSAGE_CONTENT_LENGTH });
      return false;
    }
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
      return true;
    } catch (error) {
      status.value = translate('viewer.sendFailed', { error: error instanceof Error ? error.message : String(error) });
      return false;
    } finally {
      sending.value = false;
      if (statusTimer !== null) clearTimeout(statusTimer);
      statusTimer = setTimeout(() => { status.value = translate('viewer.sendTo', { group: groupName }); }, 3000);
    }
  }

  return { value, sending, status, send };
}
