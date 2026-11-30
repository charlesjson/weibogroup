import { ref } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import { localizedError } from '../utils/api';

/** Shared lifecycle for submitting an export and updating its history. */
export function useExportSubmission(onQueued: () => void) {
  const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
  const submitting = ref<boolean>(false);
  const feedback = ref<string>('');
  const feedbackIsError = ref<boolean>(false);

  function clearFeedback(): void {
    feedback.value = '';
    feedbackIsError.value = false;
  }

  async function submit(create: () => Promise<unknown>, validationError?: string): Promise<void> {
    if (submitting.value) return;
    clearFeedback();
    if (validationError) {
      feedback.value = t(validationError);
      feedbackIsError.value = true;
      return;
    }
    submitting.value = true;
    try {
      await create();
      onQueued();
      feedback.value = t('admin.ui.exportQueued');
    } catch (error: unknown) {
      feedback.value = localizedError(error, 'common.requestFailed');
      feedbackIsError.value = true;
    } finally {
      submitting.value = false;
    }
  }

  return { submitting, feedback, feedbackIsError, clearFeedback, submit };
}
