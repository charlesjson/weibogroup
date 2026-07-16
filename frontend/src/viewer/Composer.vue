<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useComposer } from '../composables/useComposer';
import { useI18n } from 'vue-i18n';
import { MAX_MESSAGE_CONTENT_LENGTH, type Message } from '../types';
import {
  buildReplyContent,
  replyDraftLimit,
  replyTargetDetails,
} from '../utils/messageReply';

const props = defineProps<{
  accountId: string | null;
  groupId: string | null;
  groupName: string;
  replyTo: Message | null;
}>();

const emit = defineEmits<{
  (e: 'sent'): void;
  (e: 'cancel-reply'): void;
}>();

const { value, sending, status, send } = useComposer();
const { t, locale } = useI18n({ useScope: 'global' });
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const enabled = () => Boolean(props.accountId && props.groupId);
const replyDetails = computed(() => props.replyTo
  ? replyTargetDetails(
    props.replyTo,
    t('viewer.replyMediaFallback'),
    t('viewer.replyImageFallback'),
  )
  : null);
const replySender = computed(() => replyDetails.value?.sender || t('common.unknownSender'));
const replyPreview = computed(() => replyDetails.value?.quotedContent || t('viewer.replyMediaFallback'));
const draftMaxLength = computed(() => replyDetails.value
  ? replyDraftLimit(replyDetails.value)
  : MAX_MESSAGE_CONTENT_LENGTH);

watch([() => props.accountId, () => props.groupId, () => props.groupName, locale], () => {
  status.value = enabled() ? t('viewer.sendTo', { group: props.groupName }) : t('viewer.textOnly');
}, { immediate: true });

function focus(): void {
  textareaRef.value?.focus();
}

defineExpose({ focus });

function outgoingContent(): string {
  const draft = value.value;
  return replyDetails.value ? buildReplyContent(draft, replyDetails.value) : draft;
}

async function submit(): Promise<void> {
  if (!enabled() || !value.value.trim()) return;
  if (value.value.length > draftMaxLength.value) {
    status.value = t('viewer.messageTooLong', { max: draftMaxLength.value });
    return;
  }
  const sent = await send(props.accountId!, props.groupId!, props.groupName, outgoingContent());
  if (!sent) return;
  emit('cancel-reply');
  emit('sent');
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    void submit();
  }
}
</script>

<template>
  <form class="composer" @submit.prevent="submit">
    <div v-if="replyTo" class="composer-reply">
      <div class="reply-copy" role="status">
        <strong class="reply-label">{{ $t('viewer.replyingTo', { sender: replySender }) }}</strong>
        <span class="reply-preview">{{ replyPreview }}</span>
      </div>
      <button
        type="button"
        class="reply-cancel"
        :aria-label="$t('viewer.cancelReply')"
        :title="$t('viewer.cancelReply')"
        @click="emit('cancel-reply')"
      >✕</button>
    </div>
    <textarea
      ref="textareaRef"
      v-model="value"
      :disabled="!enabled() || sending"
      :maxlength="draftMaxLength"
      :placeholder="enabled() ? $t('viewer.sendTo', { group: groupName }) : $t('viewer.selectGroupToSend')"
      @keydown="onKeydown"
    />
    <div class="composer-actions">
      <span class="composer-status">{{ status }}</span>
      <button class="send-button" type="submit" :disabled="!enabled() || sending || !value.trim()">{{ $t('viewer.send') }}</button>
    </div>
  </form>
</template>

<style scoped>
.composer {
  display: grid;
  gap: 8px;
  padding: 12px 20px 14px;
  border-top: 1px solid var(--color-line);
  background: var(--color-wash);
}

.composer-reply {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 10px;
  border-left: 3px solid var(--color-accent);
  border-radius: 6px;
  background: color-mix(in srgb, var(--color-accent-soft) 55%, var(--color-surface));
}

.reply-copy {
  display: grid;
  min-width: 0;
  gap: 2px;
}

.reply-label {
  color: var(--color-accent);
  font-size: 11.5px;
  font-weight: 600;
}

.reply-preview {
  display: -webkit-box;
  overflow: hidden;
  color: var(--color-muted);
  font-size: 12px;
  line-height: 1.45;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.reply-cancel {
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--color-muted);
  cursor: pointer;
  font-size: 12px;
}

.reply-cancel:hover,
.reply-cancel:focus-visible {
  outline: none;
  background: color-mix(in srgb, var(--color-ink) 8%, transparent);
  color: var(--color-ink);
}

textarea {
  width: 100%;
  min-height: 70px;
  resize: vertical;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  padding: 8px 12px;
  outline: none;
  background: var(--color-surface);
  color: var(--color-ink);
  line-height: 1.6;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

textarea:focus {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-accent) 12%, transparent);
}

textarea:disabled {
  background: var(--color-wash);
  cursor: not-allowed;
}

.composer-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.composer-status {
  color: var(--color-muted);
  font-size: 11.5px;
}

/* Ink send button — the accent stays reserved for attention, not actions. */
.send-button {
  border: none;
  border-radius: 7px;
  background: var(--color-ink);
  color: var(--color-panel);
  padding: 7px 22px;
  font-weight: 500;
  font-size: 13px;
  transition: opacity 140ms ease;
}

.send-button:hover:not(:disabled) { opacity: 0.85; }
.send-button:disabled { opacity: 0.35; cursor: not-allowed; }
</style>
