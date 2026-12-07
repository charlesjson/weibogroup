<script setup lang="ts">
import { ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import ModalDialog from '../ModalDialog.vue';
import * as notifyApi from '../../api/notify';
import { localizedError } from '../../utils/api';
import type { ImportPreviewRow, Platform, RuleMatchType } from './model';

const props = defineProps<{
  open: boolean;
  platform: Platform;
  channelId: number;
}>();

const emit = defineEmits<{
  close: [];
  imported: [];
}>();

const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const importInput = ref<string>('');
const importPreview = ref<ImportPreviewRow[]>([]);
const submitting = ref<boolean>(false);
const modalError = ref<string>('');

watch(
  () => props.open,
  (open) => {
    if (open) {
      modalError.value = '';
    } else {
      importPreview.value = [];
      modalError.value = '';
    }
  },
);

function buildImportRows(): notifyApi.RuleImportRow[] {
  if (!props.channelId) return [];
  const raw = importInput.value.trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('导入 JSON 必须是数组');
    if (parsed.some((row: unknown) => typeof row !== 'object' || row === null || Array.isArray(row))) {
      throw new Error('导入 JSON 数组中的每一项必须是对象');
    }
    return parsed.map(
      (row: unknown) =>
        ({
          platform: props.platform,
          channelConfigId: props.channelId,
          ...(row as Record<string, unknown>),
        }) as notifyApi.RuleImportRow,
    );
  }
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [chatId, name, keywords, matchType = 'contains']: string[] = line
        .split(',')
        .map((part) => part.trim());
      return {
        platform: props.platform,
        channelConfigId: props.channelId,
        chatId,
        name,
        keywords,
        matchType: matchType as RuleMatchType,
      };
    });
}

async function previewImport(): Promise<void> {
  modalError.value = '';
  submitting.value = true;
  try {
    const rows = buildImportRows();
    importPreview.value = (await notifyApi.importRules(rows)).results ?? [];
  } catch (error: unknown) {
    modalError.value = localizedError(error);
  } finally {
    submitting.value = false;
  }
}

async function applyImport(): Promise<void> {
  modalError.value = '';
  submitting.value = true;
  try {
    const rows = buildImportRows();
    importPreview.value = (await notifyApi.importRules(rows, true)).results ?? [];
    importInput.value = '';
    emit('imported');
  } catch (error: unknown) {
    modalError.value = localizedError(error);
  } finally {
    submitting.value = false;
  }
}

function handleClose(): void {
  modalError.value = '';
  emit('close');
}
</script>

<template>
  <ModalDialog
    :open="open"
    :title="t('admin.ui.telegram.phase1.importRules')"
    width="min(760px, 100%)"
    form-id="notify-import-form"
    @close="handleClose"
    @submit="applyImport"
  >
    <div class="modal-form">
      <label class="modal-field">
        <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.importRules') }}</span>
        <textarea
          v-model="importInput"
          class="tg-input wide"
          rows="5"
          required
          :placeholder="$t('admin.ui.telegram.phase1.importPlaceholder')"
        ></textarea>
      </label>

      <div v-if="importPreview.length" class="route-list import-preview-list">
        <div
          v-for="row in importPreview"
          :key="row.index"
          class="import-preview-row"
          :class="row.ok ? 'is-ok' : 'is-err'"
        >
          <div class="import-preview-head">
            <span class="mono-value">#{{ row.index + 1 }} {{ row.chatId }}</span>
            <span>{{ row.name || row.keywords.join('、') }}</span>
            <span class="state-pill" :class="row.ok ? 'on' : 'err'">
              <i></i
              >{{
                row.ok ? $t('admin.ui.telegram.phase1.previewOk') : $t('admin.ui.telegram.phase1.previewFailed')
              }}
            </span>
          </div>
          <div v-if="!row.ok && row.error" class="import-preview-error">
            {{ row.error }}
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <div v-if="modalError" class="feedback modal-feedback" role="alert" aria-live="polite">
        {{ modalError }}
      </div>
      <button class="tg-btn ghost" type="button" @click="handleClose">{{ $t('common.close') }}</button>
      <button class="tg-btn ghost" type="button" :disabled="submitting" @click="previewImport">
        {{ $t('admin.ui.telegram.phase1.previewImport') }}
      </button>
      <button class="tg-btn" type="submit" form="notify-import-form" :disabled="submitting">
        {{ $t('admin.ui.telegram.phase1.applyImport') }}
      </button>
    </template>
  </ModalDialog>
</template>
