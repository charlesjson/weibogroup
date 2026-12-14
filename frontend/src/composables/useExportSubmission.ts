import { ref } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import { localizedError } from '../utils/api';

/** Shared lifecycle for submitting an export and updating its history. */
export function useExportSubmission<T = unknown>(onQueued: (created?: T) => void) {
  const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
  const submitting = ref<boolean>(false);
  const feedback = ref<string>('');
  const feedbackIsError = ref<boolean>(false);

  function clearFeedback(): void {
    feedback.value = '';
    feedbackIsError.value = false;
  }

  async function submit(create: () => Promise<T>, validationError?: string): Promise<T | undefined> {
    if (submitting.value) return undefined;
    clearFeedback();
    if (validationError) {
      feedback.value = t(validationError);
      feedbackIsError.value = true;
      return undefined;
    }
    submitting.value = true;
    try {
      const created: T = await create();
      onQueued(created);
      feedback.value = t('admin.ui.exportQueued');
      return created;
    } catch (error: unknown) {
      feedback.value = localizedError(error, 'common.requestFailed');
      feedbackIsError.value = true;
      return undefined;
    } finally {
      submitting.value = false;
    }
  }

  return { submitting, feedback, feedbackIsError, clearFeedback, submit };
}
