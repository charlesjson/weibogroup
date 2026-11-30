<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import ModalDialog from './ModalDialog.vue';
import { activeConfirmDialog, cancelActiveConfirmDialog, submitActiveConfirmDialog } from './confirm-dialog';

const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const inputValue = ref<string>('');
const inputRef = ref<HTMLInputElement | null>(null);

const title = computed<string>(() => activeConfirmDialog.value?.title || t('common.confirmAction'));
const confirmLabel = computed<string>(() => activeConfirmDialog.value?.confirmLabel || t('common.confirm'));
const cancelLabel = computed<string>(() => activeConfirmDialog.value?.cancelLabel || t('common.cancel'));
const canSubmit = computed<boolean>(() => {
  const current: typeof activeConfirmDialog.value = activeConfirmDialog.value;
  if (!current) return false;
  if (current.mode === 'prompt' && current.expectedValue !== undefined) {
    return inputValue.value === current.expectedValue;
  }
  return true;
});

watch(activeConfirmDialog, (current) => {
  inputValue.value = '';
  if (current?.mode === 'prompt') {
    void nextTick(() => inputRef.value?.focus());
  }
});

onBeforeUnmount(cancelActiveConfirmDialog);

function onSubmit(): void {
  if (!canSubmit.value) return;
  submitActiveConfirmDialog(inputValue.value);
}
</script>

<template>
  <ModalDialog
    :open="Boolean(activeConfirmDialog)"
    :title="title"
    width="min(440px, 100%)"
    form-id="admin-confirm-dialog-form"
    @close="cancelActiveConfirmDialog"
    @submit="onSubmit"
  >
    <template v-if="activeConfirmDialog">
      <p class="confirm-message">{{ activeConfirmDialog.message }}</p>
      <input
        v-if="activeConfirmDialog.mode === 'prompt'"
        ref="inputRef"
        v-model="inputValue"
        class="admin-control"
        type="text"
        autocomplete="off"
        :placeholder="activeConfirmDialog.placeholder"
      />
    </template>
    <template #footer>
      <button type="button" class="admin-btn secondary" @click="cancelActiveConfirmDialog">
        {{ cancelLabel }}
      </button>
      <button
        type="submit"
        form="admin-confirm-dialog-form"
        class="admin-btn"
        :class="{ danger: activeConfirmDialog?.danger }"
        :disabled="!canSubmit"
      >
        {{ confirmLabel }}
      </button>
    </template>
  </ModalDialog>
</template>

<style scoped>
.confirm-message {
  margin: 0;
  color: var(--color-ink);
  font-size: 13.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.admin-btn.danger {
  background: var(--color-danger);
  border-color: var(--color-danger);
  color: #fff;
}

.admin-btn.danger:hover:not(:disabled) {
  background: var(--color-danger-h);
  border-color: var(--color-danger-h);
}
</style>
