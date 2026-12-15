<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import ModalDialog from '../ModalDialog.vue';
import MsgTypeSuggestPopover from '../../components/MsgTypeSuggestPopover.vue';
import * as notifyApi from '../../api/notify';
import { localizedError } from '../../utils/api';
import {
  MSG_TYPE_CATALOG,
  detectMsgTypeToken,
  filterMsgTypeOptions,
  resolveCanonicalMsgType,
  type MsgTypeOption,
  type MsgTypeToken,
} from '../../utils/search-syntax';
import type { ImportPreviewRow, MonitorMessageType, Platform, RuleMatchType } from './model';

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
const importTextareaRef = ref<HTMLTextAreaElement | null>(null);
const importFocused = ref<boolean>(false);
const importCaretPos = ref<number>(0);
const syntaxActiveIndex = ref<number>(0);
const syntaxDismissed = ref<boolean>(false);

const activeImportMsgTypeToken = computed<MsgTypeToken | null>(() =>
  importFocused.value ? detectMsgTypeToken(importInput.value, importCaretPos.value) : null,
);

const importMsgTypeSuggestions = computed<MsgTypeOption[]>(() => {
  const token = activeImportMsgTypeToken.value;
  if (!token) return [];
  return filterMsgTypeOptions(token.fragment, (opt) => t(opt.labelKey));
});

const showImportMsgTypePopover = computed<boolean>(
  () => Boolean(activeImportMsgTypeToken.value && !syntaxDismissed.value),
);

watch(
  () => activeImportMsgTypeToken.value?.fragment ?? null,
  () => {
    syntaxDismissed.value = false;
    syntaxActiveIndex.value = 0;
  },
);

watch(importMsgTypeSuggestions, (list) => {
  if (syntaxActiveIndex.value >= list.length) {
    syntaxActiveIndex.value = list.length ? 0 : -1;
  }
});

function syncImportCaret(): void {
  importCaretPos.value = importTextareaRef.value?.selectionStart ?? importInput.value.length;
}

function onImportInput(): void {
  syncImportCaret();
  syntaxDismissed.value = false;
}

function onImportFocus(): void {
  importFocused.value = true;
  syncImportCaret();
}

function onImportBlur(): void {
  importFocused.value = false;
}

function insertTextAtCaret(insertion: string, replaceToken?: MsgTypeToken): void {
  const current = importInput.value;
  const start = replaceToken ? replaceToken.start : importCaretPos.value;
  const end = replaceToken ? replaceToken.end : importCaretPos.value;
  const nextText = `${current.slice(0, start)}${insertion}${current.slice(end)}`;
  const nextCaret = start + insertion.length;
  importInput.value = nextText;
  importCaretPos.value = nextCaret;
  syntaxDismissed.value = true;
  void nextTick(() => {
    importTextareaRef.value?.focus();
    importTextareaRef.value?.setSelectionRange(nextCaret, nextCaret);
  });
}

function selectImportMsgType(opt: MsgTypeOption): void {
  const token =
    activeImportMsgTypeToken.value ?? detectMsgTypeToken(importInput.value, importCaretPos.value);
  insertTextAtCaret(opt.value, token ?? undefined);
}

function onImportKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229 || !showImportMsgTypePopover.value) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    syntaxDismissed.value = true;
    return;
  }
  const list = importMsgTypeSuggestions.value;
  if (!list.length) return;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    syntaxActiveIndex.value = (syntaxActiveIndex.value + 1) % list.length;
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    syntaxActiveIndex.value = (syntaxActiveIndex.value - 1 + list.length) % list.length;
  } else if (event.key === 'Enter' || event.key === 'Tab') {
    event.preventDefault();
    const chosen = list[Math.max(0, syntaxActiveIndex.value)] ?? list[0];
    if (chosen) selectImportMsgType(chosen);
  }
}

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
      const [chatId, name, keywords, matchType = 'contains', rawTypes = '']: string[] = line
        .split(',')
        .map((part) => part.trim());
      const messageTypes = rawTypes
        ? rawTypes
            .split(/[|;]/)
            .map((item) => resolveCanonicalMsgType(item) ?? (item.trim().toLowerCase() as MonitorMessageType))
            .filter(Boolean)
        : undefined;
      return {
        platform: props.platform,
        channelConfigId: props.channelId,
        chatId,
        name,
        keywords,
        matchType: (matchType || 'contains') as RuleMatchType,
        ...(messageTypes?.length ? { messageTypes } : {}),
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
      <div class="modal-field">
        <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.importRules') }}</span>
        <div class="syntax-input-wrap">
          <textarea
            ref="importTextareaRef"
            v-model="importInput"
            class="tg-input wide"
            rows="5"
            required
            :placeholder="$t('admin.ui.telegram.phase1.importPlaceholder')"
            @input="onImportInput"
            @focus="onImportFocus"
            @blur="onImportBlur"
            @click="syncImportCaret"
            @keyup="syncImportCaret"
            @keydown="onImportKeydown"
          ></textarea>
          <MsgTypeSuggestPopover
            v-if="showImportMsgTypePopover"
            :options="importMsgTypeSuggestions"
            :active-index="syntaxActiveIndex"
            :show-prefix="false"
            @hover="syntaxActiveIndex = $event"
            @select="selectImportMsgType"
          />
        </div>
        <div class="import-msgtypes-bar">
          <span class="modal-field-hint">{{ $t('admin.ui.telegram.phase1.importMessageTypesHint') }}</span>
          <button
            v-for="opt in MSG_TYPE_CATALOG"
            :key="opt.value"
            type="button"
            class="var-chip"
            :title="opt.value"
            @mousedown.prevent="insertTextAtCaret(opt.value)"
          >
            {{ $t(opt.labelKey) }} · <code>{{ opt.value }}</code>
          </button>
        </div>
      </div>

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
