<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import ModalDialog from '../ModalDialog.vue';
import * as notifyApi from '../../api/notify';
import { localizedError } from '../../utils/api';
import { copyToClipboard } from '../../utils/clipboard';
import { buildBindCommand, buildTelegramDeepLink, type PermissionLevel } from './model';
import { useNotifyCopy } from './labels';

const props = defineProps<{
  open: boolean;
  botUsername?: string;
}>();

const emit = defineEmits<{
  close: [];
  created: [payload: { id?: number; code: string }];
}>();

const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const { copy } = useNotifyCopy();

const level = ref<PermissionLevel>('admin');
const maxUses = ref<number>(1);
const expiresHours = ref<number>(24);
const note = ref<string>('');
const generatedCode = ref<string>('');
const submitting = ref<boolean>(false);
const modalError = ref<string>('');
const copiedField = ref<'code' | 'bind' | 'link' | ''>('');

let copyTimer: ReturnType<typeof setTimeout> | undefined;

const bindCommand = computed<string>(() => buildBindCommand(generatedCode.value));

const deepLink = computed<string>(() =>
  props.botUsername && generatedCode.value ? buildTelegramDeepLink(props.botUsername, generatedCode.value) : '',
);

watch(
  () => props.open,
  (open) => {
    if (open) {
      modalError.value = '';
      copiedField.value = '';
    }
  },
);

onUnmounted(() => {
  if (copyTimer) clearTimeout(copyTimer);
});

async function copyText(text: string, field: 'code' | 'bind' | 'link'): Promise<void> {
  if (!text) return;
  try {
    await copyToClipboard(text);
  } catch {
    return;
  }
  copiedField.value = field;
  if (copyTimer) clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    copiedField.value = '';
  }, 1800);
}

function handleClose(): void {
  modalError.value = '';
  emit('close');
}

async function handleSubmit(): Promise<void> {
  submitting.value = true;
  modalError.value = '';
  try {
    const result = await notifyApi.createAuthCode({
      level: level.value,
      maxUses: Math.max(1, Number(maxUses.value || 1)),
      expiresAt: Math.floor(Date.now() / 1000) + Math.max(1, Number(expiresHours.value || 24)) * 3600,
      note: note.value,
    });
    generatedCode.value = result.code;
    note.value = '';
    emit('created', { id: result.id, code: result.code });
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
    :title="t('admin.ui.telegram.phase1.generateCodeTitle')"
    width="min(640px, 100%)"
    form-id="notify-auth-code-form"
    @close="handleClose"
    @submit="handleSubmit"
  >
    <div class="modal-form">
      <div class="row">
        <label class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.accessLevel') }}</span>
          <select v-model="level" class="tg-input">
            <option value="viewer">{{ $t('admin.ui.telegram.phase1.levelViewer') }}</option>
            <option value="admin">{{ $t('admin.ui.telegram.phase1.levelAdmin') }}</option>
            <option value="owner">{{ $t('admin.ui.telegram.phase1.levelOwner') }}</option>
          </select>
        </label>
        <label class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.maxUses') }}</span>
          <input v-model.number="maxUses" class="tg-input" type="number" min="1" step="1" required />
        </label>
        <label class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.expiresHours') }}</span>
          <input v-model.number="expiresHours" class="tg-input" type="number" min="1" step="1" required />
        </label>
      </div>

      <label class="modal-field">
        <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.codeNote') }}</span>
        <input
          v-model="note"
          class="tg-input wide"
          autocomplete="off"
          :placeholder="$t('admin.ui.telegram.phase1.codeNote')"
        />
      </label>

      <div v-if="generatedCode" class="generated-code-box">
        <code class="generated-code">{{ generatedCode }}</code>
        <div class="generated-code-actions">
          <button
            type="button"
            class="tg-btn ghost compact-btn"
            @click="copyText(generatedCode, 'code')"
          >
            {{ copiedField === 'code' ? copy('copied') : copy('copyCode') }}
          </button>
          <button
            type="button"
            class="tg-btn ghost compact-btn"
            @click="copyText(bindCommand, 'bind')"
          >
            {{ copiedField === 'bind' ? copy('copied') : copy('copyBindCmd') }}
          </button>
          <template v-if="deepLink">
            <a
              :href="deepLink"
              target="_blank"
              rel="noopener noreferrer"
              class="tg-btn compact-btn deep-link-btn"
            >
              {{ copy('openTelegramBind') }}
            </a>
            <button
              type="button"
              class="tg-btn ghost compact-btn"
              @click="copyText(deepLink, 'link')"
            >
              {{ copiedField === 'link' ? copy('copied') : copy('copyDeepLink') }}
            </button>
          </template>
        </div>
      </div>
    </div>

    <template #footer>
      <div v-if="modalError" class="feedback modal-feedback" role="alert" aria-live="polite">
        {{ modalError }}
      </div>
      <button class="tg-btn ghost" type="button" @click="handleClose">
        {{ $t('common.close') }}
      </button>
      <button class="tg-btn" type="submit" form="notify-auth-code-form" :disabled="submitting">
        {{ $t('admin.ui.telegram.phase1.generateCode') }}
      </button>
    </template>
  </ModalDialog>
</template>
