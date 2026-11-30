import { ref, onUnmounted, type Ref } from 'vue';
import { localizedError } from '../utils/api';
import { sendGroupMessage } from '../api/messages';
import { translate } from '../i18n';
import { MAX_MESSAGE_CONTENT_LENGTH } from '../types';

export interface ComposerComposable {
  value: Ref<string>;
  sending: Ref<boolean>;
  status: Ref<string>;
  send: (accountId: string, groupId: string, groupName: string, outgoingContent?: string) => Promise<boolean>;
}

export function useComposer(
  sendRequest: (accountId: string, groupId: string, content: string) => Promise<unknown> = sendGroupMessage,
  currentScope: () => string = () => '',
): ComposerComposable {
  const value: Ref<string> = ref<string>('');
  const sending: Ref<boolean> = ref<boolean>(false);
  const status: Ref<string> = ref<string>('');
  let statusTimer: ReturnType<typeof setTimeout> | null = null;

  onUnmounted(() => {
    if (statusTimer !== null) clearTimeout(statusTimer);
  });

  async function send(
    accountId: string,
    groupId: string,
    groupName: string,
    outgoingContent = value.value,
  ): Promise<boolean> {
    const content: string = outgoingContent;
    if (!content.trim() || sending.value) return false;
    if (content.length > MAX_MESSAGE_CONTENT_LENGTH) {
      status.value = translate('viewer.messageTooLong', { max: MAX_MESSAGE_CONTENT_LENGTH });
      return false;
    }
    sending.value = true;
    const draft: string = value.value;
    const scope: string = currentScope();
    status.value = translate('viewer.sending');
    try {
      await sendRequest(accountId, groupId, content);
      if (currentScope() === scope) {
        if (value.value === draft) value.value = '';
        status.value = translate('viewer.sent');
      }
      return true;
    } catch (error: unknown) {
      if (currentScope() === scope)
        status.value = translate('viewer.sendFailed', { error: localizedError(error) });
      return false;
    } finally {
      sending.value = false;
      if (statusTimer !== null) clearTimeout(statusTimer);
      statusTimer = setTimeout(() => {
        if (currentScope() === scope) status.value = translate('viewer.sendTo', { group: groupName });
      }, 3000);
    }
  }

  return { value, sending, status, send };
}
