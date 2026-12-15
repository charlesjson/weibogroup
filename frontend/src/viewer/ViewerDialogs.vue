<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import ActionIcon from '../components/ActionIcon.vue';
import type { ConfirmDialogState } from '../composables/useConfirmDialog';
import type { DmDialogTarget } from '../composables/useDirectMessages';
import type { Account } from '../types';

const props = defineProps<{
  dmTarget: DmDialogTarget | null;
  dmText: string;
  dmSending: boolean;
  dmError: string;
  activeAccount?: Account;
  confirmDialog: ConfirmDialogState | null;
}>();

const emit = defineEmits<{
  'update:dmText': [value: string];
  'close-dm': [];
  'submit-dm': [];
  rescan: [account: Account];
  'close-confirm': [];
  'submit-confirm': [];
}>();

const dmTextareaRef = ref<HTMLTextAreaElement | null>(null);

const localDmText = computed<string>({
  get: () => props.dmText,
  set: (value: string) => emit('update:dmText', value),
});

watch(
  () => props.dmTarget,
  (target) => {
    if (target) {
      void nextTick(() => dmTextareaRef.value?.focus());
    }
  },
  { immediate: true },
);
</script>

<template>
  <div v-if="dmTarget" class="dm-modal-backdrop" role="presentation" @click.self="emit('close-dm')">
    <div
      class="dm-modal"
      role="dialog"
      aria-modal="true"
      :aria-label="$t('viewer.dmDialogTitle', { recipient: dmTarget.name })"
    >
      <div class="dm-modal-header">
        <strong>{{ $t('viewer.dmDialogTitle', { recipient: dmTarget.name }) }}</strong>
        <span class="dm-modal-uid">UID: {{ dmTarget.uid }}</span>
      </div>
      <div v-if="activeAccount && activeAccount.online === false" class="dm-modal-offline" role="alert">
        <span>{{ $t('viewer.accountOfflineWarning') }}</span>
        <button type="button" class="dm-rescan-btn" @click="emit('rescan', activeAccount)">
          <ActionIcon name="rescan" />
          <span>{{ $t('viewer.rescanAccount') }}</span>
        </button>
      </div>
      <textarea
        ref="dmTextareaRef"
        v-model="localDmText"
        class="dm-modal-input"
        rows="4"
        maxlength="2000"
        :disabled="dmSending"
        :placeholder="$t('viewer.dmPlaceholder')"
        @keydown.ctrl.enter.prevent="emit('submit-dm')"
        @keydown.meta.enter.prevent="emit('submit-dm')"
      ></textarea>
      <div v-if="dmError" class="dm-modal-error">{{ dmError }}</div>
      <div class="dm-modal-actions">
        <button type="button" class="dm-modal-btn" :disabled="dmSending" @click="emit('close-dm')">
          {{ $t('common.cancel') }}
        </button>
        <button
          type="button"
          class="dm-modal-btn primary"
          :disabled="dmSending || !localDmText.trim()"
          @click="emit('submit-dm')"
        >
          {{ dmSending ? $t('viewer.dmSending') : $t('viewer.dmSend') }}
        </button>
      </div>
    </div>
  </div>
  <div
    v-if="confirmDialog"
    class="dm-modal-backdrop"
    role="presentation"
    @click.self="emit('close-confirm')"
  >
    <div
      class="dm-modal confirm-modal"
      role="alertdialog"
      aria-modal="true"
      :aria-label="confirmDialog.title"
    >
      <div class="dm-modal-header">
        <strong>{{ confirmDialog.title }}</strong>
      </div>
      <p class="confirm-modal-message">{{ confirmDialog.message }}</p>
      <div class="dm-modal-actions">
        <button
          type="button"
          class="dm-modal-btn"
          :disabled="confirmDialog.busy"
          @click="emit('close-confirm')"
        >
          {{ $t('common.cancel') }}
        </button>
        <button
          type="button"
          class="dm-modal-btn"
          :class="confirmDialog.danger ? 'danger' : 'primary'"
          :disabled="confirmDialog.busy"
          @click="emit('submit-confirm')"
        >
          {{ confirmDialog.confirmLabel }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.dm-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 10025;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgb(0 0 0 / 42%);
}

.dm-modal {
  width: min(100%, 420px);
  display: grid;
  gap: 10px;
  padding: 16px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
  color: var(--color-ink);
  box-shadow: var(--shadow-card);
}

.dm-modal-header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.dm-modal-uid {
  font-size: 12px;
  color: var(--color-muted);
}

.dm-modal-input {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  padding: 8px 10px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-ink);
  font: inherit;
  font-size: 13px;
}

.dm-modal-error {
  font-size: 12px;
  color: var(--color-danger);
}

.dm-modal-offline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border: 1px solid color-mix(in srgb, var(--color-warn) 35%, var(--color-line));
  border-radius: 7px;
  background: color-mix(in srgb, var(--color-warn) 10%, var(--color-surface));
  color: var(--color-warn);
  font-size: 12px;
}

.dm-modal-offline .dm-rescan-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  padding: 4px 10px;
  border: 1px solid var(--color-accent);
  border-radius: 6px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.dm-modal-offline .dm-rescan-btn:hover {
  background: var(--color-accent-h, var(--color-accent));
  border-color: var(--color-accent-h, var(--color-accent));
}

.dm-modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.dm-modal-btn {
  padding: 6px 12px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-ink);
  cursor: pointer;
  font-size: 13px;
}

.dm-modal-btn.primary {
  border-color: var(--color-accent);
  background: var(--color-accent);
  color: #fff;
}

.dm-modal-btn.danger {
  border-color: var(--color-danger);
  background: var(--color-danger);
  color: #fff;
}

.dm-modal-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.confirm-modal-message {
  margin: 0;
  font-size: 13px;
  line-height: 1.55;
  color: var(--color-ink);
}
</style>
