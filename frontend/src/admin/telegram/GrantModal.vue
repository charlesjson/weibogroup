<script setup lang="ts">
import { ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import ModalDialog from '../ModalDialog.vue';
import * as notifyApi from '../../api/notify';
import { localizedError } from '../../utils/api';
import { formatTargetDisplay, type PermissionLevel, type Platform, type TargetRow } from './model';
import { useNotifyCopy } from './labels';

const props = defineProps<{
  open: boolean;
  platform: Platform;
  channelId: number;
  targets: TargetRow[];
}>();

const emit = defineEmits<{
  close: [];
  saved: [];
}>();

const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const { copy } = useNotifyCopy();

const selectedTargetChatId = ref<string>('');
const chatId = ref<string>('');
const userId = ref<string>('');
const level = ref<PermissionLevel>('viewer');
const submitting = ref<boolean>(false);
const modalError = ref<string>('');

watch(
  () => props.open,
  (open) => {
    if (open) {
      selectedTargetChatId.value = '';
      chatId.value = '';
      userId.value = '';
      level.value = 'viewer';
      modalError.value = '';
    }
  },
);

function onPickTarget(value: string): void {
  selectedTargetChatId.value = value;
  if (value) chatId.value = value;
}

function handleClose(): void {
  modalError.value = '';
  emit('close');
}

async function handleSubmit(): Promise<void> {
  if (!props.channelId || !chatId.value.trim()) return;
  submitting.value = true;
  modalError.value = '';
  try {
    await notifyApi.createGrant({
      platform: props.platform,
      channelConfigId: props.channelId,
      chatId: chatId.value.trim(),
      userId: userId.value.trim(),
      level: level.value,
    });
    emit('saved');
  } catch (error: unknown) {
    modalError.value = localizedError(error);
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <ModalDialog
    :open="open"
    :title="t('admin.ui.telegram.phase1.addGrantTitle')"
    width="min(620px, 100%)"
    form-id="notify-grant-form"
    @close="handleClose"
    @submit="handleSubmit"
  >
    <div class="modal-form">
      <label v-if="targets.length" class="modal-field">
        <span class="modal-field-label">{{ copy('pickExistingTarget') }}</span>
        <select
          :value="selectedTargetChatId"
          class="tg-input"
          @change="onPickTarget(($event.target as HTMLSelectElement).value)"
        >
          <option value="">{{ copy('pickExistingTargetPlaceholder') }}</option>
          <option v-for="target in targets" :key="target.id" :value="target.chatId">
            {{ formatTargetDisplay(target) }}
          </option>
        </select>
      </label>

      <div class="row">
        <label class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.grantChat') }}</span>
          <input
            v-model="chatId"
            class="tg-input"
            autocomplete="off"
            required
            :placeholder="$t('admin.ui.telegram.phase1.grantChat')"
          />
        </label>
        <label class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.grantUser') }}</span>
          <input
            v-model="userId"
            class="tg-input"
            autocomplete="off"
            :placeholder="$t('admin.ui.telegram.phase1.grantUser')"
          />
        </label>
        <label class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.accessLevel') }}</span>
          <select v-model="level" class="tg-input">
            <option value="viewer">{{ $t('admin.ui.telegram.phase1.levelViewer') }}</option>
            <option value="admin">{{ $t('admin.ui.telegram.phase1.levelAdmin') }}</option>
            <option value="owner">{{ $t('admin.ui.telegram.phase1.levelOwner') }}</option>
          </select>
        </label>
      </div>
    </div>

    <template #footer>
      <div v-if="modalError" class="feedback modal-feedback" role="alert" aria-live="polite">
        {{ modalError }}
      </div>
      <button class="tg-btn ghost" type="button" @click="handleClose">{{ $t('common.close') }}</button>
      <button class="tg-btn" type="submit" form="notify-grant-form" :disabled="submitting">
        {{ $t('admin.ui.telegram.phase1.add') }}
      </button>
    </template>
  </ModalDialog>
</template>
