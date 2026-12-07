<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import ModalDialog from '../ModalDialog.vue';
import * as notifyApi from '../../api/notify';
import { localizedError } from '../../utils/api';
import { splitMultiValue, type Platform, type TargetParseItem, type TargetParseResult } from './model';
import { useNotifyCopy } from './labels';

const props = defineProps<{
  open: boolean;
  platform: Platform;
  channelId: number;
}>();

const emit = defineEmits<{
  close: [];
  saved: [];
}>();

const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const { copy } = useNotifyCopy();

const input = ref<string>('');
const parsing = ref<boolean>(false);
const submitting = ref<boolean>(false);
const modalError = ref<string>('');
const parsedSnapshot = ref<string>('');
const parseResult = ref<TargetParseResult | null>(null);

let parseTimer: ReturnType<typeof setTimeout> | undefined;
let parseController: AbortController | null = null;
let parseSeq = 0;

function abortParse(): void {
  parseSeq += 1;
  parseController?.abort();
  parseController = null;
  parsing.value = false;
}

const lines = computed<string[]>(() => splitMultiValue(input.value));

function kindLabel(item: TargetParseItem): string {
  if (props.platform === 'discord') {
    return item.ok ? copy('targetKindNumeric') : copy('targetKindUnknown');
  }
  switch (item.kind) {
    case 'username':
      return copy('targetKindUsername');
    case 'numeric':
      return copy('targetKindNumeric');
    case 'invite':
      return copy('targetKindInvite');
    default:
      return copy('targetKindUnknown');
  }
}

function isItemValid(item: TargetParseItem): boolean {
  if (props.platform === 'discord') return Boolean(item.ok && item.chatId);
  return Boolean(item.chatId && item.kind !== 'invite' && item.kind !== 'unknown');
}

async function runParse(): Promise<TargetParseResult | null> {
  const currentLines = lines.value;
  abortParse();
  if (!currentLines.length) {
    parseResult.value = null;
    parsedSnapshot.value = '';
    return null;
  }
  const seq = parseSeq;
  const controller = new AbortController();
  parseController = controller;
  const snapshot = currentLines.join('\n');
  parsing.value = true;
  modalError.value = '';
  try {
    const result = await notifyApi.parseTargetsDetail(props.platform, currentLines, controller.signal);
    if (seq !== parseSeq || controller.signal.aborted) return null;
    parseResult.value = result;
    parsedSnapshot.value = snapshot;
    return result;
  } catch (error: unknown) {
    if (seq !== parseSeq || controller.signal.aborted) return null;
    modalError.value = localizedError(error);
    return null;
  } finally {
    if (seq === parseSeq) {
      parseController = null;
      parsing.value = false;
    }
  }
}

watch(
  () => props.open,
  (open) => {
    if (parseTimer) {
      clearTimeout(parseTimer);
      parseTimer = undefined;
    }
    abortParse();
    if (open) {
      input.value = '';
      parseResult.value = null;
      parsedSnapshot.value = '';
      modalError.value = '';
    }
  },
);

watch(input, () => {
  modalError.value = '';
  if (parseTimer) clearTimeout(parseTimer);
  if (!props.open || !lines.value.length) {
    abortParse();
    parseResult.value = null;
    parsedSnapshot.value = '';
    return;
  }
  parseTimer = setTimeout(() => {
    void runParse();
  }, 350);
});

onUnmounted(() => {
  if (parseTimer) clearTimeout(parseTimer);
  abortParse();
});

function handleClose(): void {
  if (parseTimer) {
    clearTimeout(parseTimer);
    parseTimer = undefined;
  }
  abortParse();
  modalError.value = '';
  emit('close');
}

async function handleSubmit(): Promise<void> {
  if (!props.channelId || !lines.value.length) return;
  if (parseTimer) {
    clearTimeout(parseTimer);
    parseTimer = undefined;
  }
  submitting.value = true;
  modalError.value = '';
  try {
    const snapshot = lines.value.join('\n');
    const result =
      parseResult.value && parsedSnapshot.value === snapshot ? parseResult.value : await runParse();
    if (!result) return;
    if (!result.targets.length) {
      modalError.value = copy('targetParseEmpty');
      return;
    }
    await Promise.all(
      result.targets.map((chatId) =>
        notifyApi.createTarget({
          platform: props.platform,
          channelConfigId: props.channelId,
          chatId,
          source: 'manual',
        }),
      ),
    );
    input.value = '';
    parseResult.value = null;
    parsedSnapshot.value = '';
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
    :title="t('admin.ui.telegram.phase1.addTargetTitle')"
    width="min(620px, 100%)"
    form-id="notify-target-form"
    @close="handleClose"
    @submit="handleSubmit"
  >
    <div class="modal-form">
      <label class="modal-field">
        <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.target') }}</span>
        <textarea
          v-model="input"
          class="tg-input wide"
          rows="4"
          required
          :placeholder="copy('targetTextareaPlaceholder')"
        ></textarea>
      </label>

      <div class="target-parse-bar">
        <button
          type="button"
          class="tg-btn ghost compact-btn"
          :disabled="parsing || submitting || !lines.length"
          @click="runParse"
        >
          {{ parsing ? copy('targetParsing') : copy('targetParsePreviewBtn') }}
        </button>
        <span v-if="parseResult" class="muted">
          {{
            copy('targetParseSummary', {
              valid: parseResult.targets.length,
              total: parseResult.resolved.length,
            })
          }}
        </span>
      </div>

      <div v-if="parseResult && parseResult.resolved.length" class="target-preview">
        <div
          v-for="(item, idx) in parseResult.resolved"
          :key="idx"
          class="preview-line"
          :class="isItemValid(item) ? 'ok' : 'warn'"
        >
          <span class="level-pill" :class="isItemValid(item) ? 'pill-ok' : 'pill-warn'">
            {{ kindLabel(item) }}
          </span>
          <span v-if="item.chatId && isItemValid(item)" class="chip">{{ item.chatId }}</span>
          <span class="preview-raw">{{ item.raw }}</span>
          <span v-if="item.warning" class="preview-warning">{{ item.warning }}</span>
        </div>
      </div>
    </div>

    <template #footer>
      <div v-if="modalError" class="feedback modal-feedback" role="alert" aria-live="polite">
        {{ modalError }}
      </div>
      <button class="tg-btn ghost" type="button" @click="handleClose">{{ $t('common.close') }}</button>
      <button
        class="tg-btn"
        type="submit"
        form="notify-target-form"
        :disabled="submitting || parsing || !lines.length"
      >
        {{ $t('admin.ui.telegram.phase1.add') }}
      </button>
    </template>
  </ModalDialog>
</template>
