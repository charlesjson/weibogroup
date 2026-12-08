<script setup lang="ts">
import { computed, nextTick, ref, watch, inject } from 'vue';
import { outboxKey, type createOutbox } from '../composables/useOutbox';
import { useComposer } from '../composables/useComposer';
import { useAttachments } from '../composables/useAttachments';
import { useI18n, type Composer } from 'vue-i18n';
import { MAX_MESSAGE_CONTENT_LENGTH, type Message } from '../types';
import { listGroupMembers } from '../api/accounts';
import {
  sendGroupMessage,
  sendGroupImage,
  sendGroupVideo,
  sendGroupFile,
} from '../api/messages';
import { localizedError } from '../utils/api';
import { formatBytes } from '../utils/format';
import { fileExtBadge } from '../utils/clipboard';
import WeiboEmojiPicker from './WeiboEmojiPicker.vue';
import {
  buildReplyContent,
  replyDraftLimit,
  replyTargetDetails,
  type ReplyTargetDetails,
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

const outbox: ReturnType<typeof createOutbox> = inject(outboxKey)!;
const { value, sending, status, send }: ReturnType<typeof useComposer> = useComposer(
  (accountId, groupId, content) => {
    const target: Message | null = props.replyTo;
    const draft: string = value.value;
    const quote: Parameters<typeof outbox.send>[0]['quote'] =
      target && replyDetails.value
        ? {
            sender: replyDetails.value.sender,
            text: value.value,
            messageId: target.messageId,
            quotedContent: replyDetails.value.quotedContent,
            nested: target.quote ?? { sender: null, text: target.content ?? '', nested: null },
          }
        : undefined;
    return outbox.send(
      { accountId, groupId, groupName: props.groupName, content: value.value, quote },
      async (requestKey) => {
        const result: Awaited<ReturnType<typeof sendGroupMessage>> = await sendGroupMessage(
          accountId,
          groupId,
          content,
          requestKey,
        );
        if (props.accountId === accountId && props.groupId === groupId) {
          if (value.value === draft) {
            value.value = '';
            if (props.replyTo === target) emit('cancel-reply');
          }
        }
        return result;
      },
    );
  },
  () => `${props.accountId}/${props.groupId}`,
);
const { t, locale }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const enabled = (): boolean => Boolean(props.accountId && props.groupId);
const replyDetails = computed<ReplyTargetDetails | null>(() =>
  props.replyTo
    ? replyTargetDetails(props.replyTo, t('viewer.replyMediaFallback'), t('viewer.replyImageFallback'))
    : null,
);
const replySender = computed<string>(() => replyDetails.value?.sender || t('common.unknownSender'));
const replyPreview = computed<string>(
  () => replyDetails.value?.quotedContent || t('viewer.replyMediaFallback'),
);
const draftMaxLength = computed<number>(() =>
  replyDetails.value ? replyDraftLimit(replyDetails.value) : MAX_MESSAGE_CONTENT_LENGTH,
);

watch(
  [() => props.accountId, () => props.groupId, () => props.groupName, locale],
  () => {
    status.value = enabled() ? t('viewer.sendTo', { group: props.groupName }) : t('viewer.textOnly');
  },
  { immediate: true },
);

// Personal mentions in Weibo webchat travel in content as "@screenName ".
const mentionQuery = ref<string | null>(null);
const mentionIndex = ref<number>(0);
type MentionCandidate = { uid: string; name: string };
const mentionCandidates = ref<MentionCandidate[]>([]);
const mentionStatusLabels = {
  loading: 'common.loading',
  ready: 'viewer.noMentionMembers',
  failed: 'viewer.mentionLoadFailed',
} as const;
const mentionState = ref<keyof typeof mentionStatusLabels>('ready');
const mentionList = ref<HTMLUListElement | null>(null);
let recentMembers: MentionCandidate[] | null = null;

function closeMention(): void {
  mentionQuery.value = null;
}

watch([() => props.accountId, () => props.groupId], () => {
  recentMembers = null;
  closeMention();
  resetAttachments();
  closeEmojiPicker();
});

watch(mentionQuery, (query, _, onCleanup) => {
  mentionCandidates.value = [];
  mentionIndex.value = 0;
  const { accountId, groupId }: typeof props = props;
  if (query === null || !accountId || !groupId) return;
  if (!query && recentMembers) {
    mentionCandidates.value = recentMembers;
    mentionState.value = 'ready';
    return;
  }
  mentionState.value = 'loading';
  const controller: AbortController = new AbortController();
  const timer: ReturnType<typeof setTimeout> = setTimeout(
    async () => {
      const params: URLSearchParams = new URLSearchParams({ limit: '20' });
      if (query) params.set('q', query);
      try {
        const { members }: Awaited<ReturnType<typeof listGroupMembers>> = await listGroupMembers(
          accountId,
          groupId,
          params,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        const candidates: { uid: string; name: string }[] = members.flatMap(({ uid, screenName }) =>
          screenName?.trim() ? [{ uid, name: screenName.trim() }] : [],
        );
        if (!query) recentMembers = candidates;
        mentionCandidates.value = candidates;
        mentionState.value = 'ready';
      } catch {
        if (!controller.signal.aborted) mentionState.value = 'failed';
      }
    },
    query ? 120 : 0,
  );
  onCleanup(() => {
    clearTimeout(timer);
    controller.abort();
  });
});

// Accept an @ immediately after Chinese text or punctuation, while leaving email addresses alone.
function currentMention(el: HTMLTextAreaElement): RegExpMatchArray | null {
  if (el.selectionStart !== el.selectionEnd) return null;
  return el.value.slice(0, el.selectionStart).match(/(?<![a-zA-Z0-9_.+%@-])@([^\s@]{0,100})$/u);
}

function refreshMention(): void {
  const el: HTMLTextAreaElement | null = textareaRef.value;
  mentionQuery.value = el ? (currentMention(el)?.[1] ?? null) : null;
}

function insertDraftText(insert: string, start: number, end: number): boolean {
  const el: HTMLTextAreaElement | null = textareaRef.value;
  const current: string = el ? el.value : value.value;
  const next: string = current.slice(0, start) + insert + current.slice(end);
  if (next.length > draftMaxLength.value) {
    status.value = t('viewer.messageTooLong', { max: draftMaxLength.value });
    el?.focus();
    return false;
  }
  value.value = next;
  if (el) {
    const caret: number = start + insert.length;
    void nextTick(() => {
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  }
  return true;
}

function insertMention(name: string, start: number): void {
  const el: HTMLTextAreaElement | null = textareaRef.value;
  if (!el || !enabled()) return;
  const prefix: string = el.value.slice(0, start);
  const space: '' | ' ' = /[a-zA-Z0-9_.+%@-]$/u.test(prefix) ? ' ' : '';
  closeMention();
  insertDraftText(`${space}@${name} `, start, el.selectionEnd);
}

function selectMention(name: string): void {
  const el: HTMLTextAreaElement | null = textareaRef.value;
  const match: RegExpMatchArray | null = el && currentMention(el);
  if (match?.index !== undefined && match[1] === mentionQuery.value) insertMention(name, match.index);
}

function mentionSender(name: string): void {
  const el: HTMLTextAreaElement | null = textareaRef.value;
  if (el) insertMention(name, currentMention(el)?.index ?? el.selectionStart);
}

function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) return;
  if (mentionQuery.value !== null) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMention();
      return;
    }
    const candidates: typeof mentionCandidates.value = mentionCandidates.value;
    if (candidates.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const delta: 1 | -1 = event.key === 'ArrowDown' ? 1 : -1;
      mentionIndex.value = (mentionIndex.value + delta + candidates.length) % candidates.length;
      mentionList.value?.children[mentionIndex.value]?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (!event.shiftKey && (event.key === 'Enter' || event.key === 'Tab')) {
      const candidate: (typeof candidates)[number] = candidates[mentionIndex.value];
      if (candidate) {
        event.preventDefault();
        selectMention(candidate.name);
        return;
      }
      if (event.key === 'Enter' && mentionState.value === 'loading') {
        event.preventDefault();
        return;
      }
    }
  }
  if (event.key === 'Escape') {
    if (showEmojiPicker.value) {
      event.preventDefault();
      event.stopPropagation();
      closeEmojiPicker();
      return;
    }
    if (props.replyTo) {
      event.preventDefault();
      event.stopPropagation();
      emit('cancel-reply');
      return;
    }
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    void submit();
  }
}

const showCharCount = computed<boolean>(
  () =>
    value.value.length > 0 &&
    (value.value.length >= Math.floor(draftMaxLength.value * 0.7) || Boolean(props.replyTo)),
);
const charCountState = computed<'normal' | 'warn' | 'limit'>(() => {
  if (value.value.length >= draftMaxLength.value) return 'limit';
  if (value.value.length >= Math.floor(draftMaxLength.value * 0.9)) return 'warn';
  return 'normal';
});

function resizeTextarea(): void {
  const el: HTMLTextAreaElement | null = textareaRef.value;
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(200, Math.max(70, el.scrollHeight))}px`;
}

watch(value, () => {
  void nextTick(resizeTextarea);
});

const {
  pendingImage,
  pendingVideo,
  pendingVideoMetadata,
  pendingFile,
  isDraggingFile,
  clearPendingImage,
  clearPendingVideo,
  clearPendingFile,
  resetAttachments,
  onPickImage,
  onPickVideo,
  onPickFile,
  onPaste,
  onDragEnter,
  onDragOver,
  onDragLeave,
  onDrop,
} = useAttachments({
  canAttach: enabled,
  onError: (msg) => {
    status.value = msg;
  },
  onBeforeAttach: closeMention,
  t,
});

function focus(): void {
  textareaRef.value?.focus();
}

defineExpose({ focus, mentionSender });

// ── image/video/file send refs & state ───────────────────────────────────
const sendingImage = ref<boolean>(false);
const fileInputRef = ref<HTMLInputElement | null>(null);
const videoInputRef = ref<HTMLInputElement | null>(null);
const sendingVideo = ref<boolean>(false);
const attachmentFileInputRef = ref<HTMLInputElement | null>(null);
const sendingFile = ref<boolean>(false);

async function sendPendingImage(): Promise<void> {
  if (!enabled() || !pendingImage.value || sendingImage.value || !props.accountId || !props.groupId) return;
  sendingImage.value = true;
  status.value = t('viewer.sendingImage');
  const image: typeof pendingImage.value = pendingImage.value;
  const accountId: string = props.accountId,
    groupId: string = props.groupId;
  try {
    await outbox.send(
      {
        accountId,
        groupId,
        groupName: props.groupName,
        content: '',
        file: image.blob,
        fileName: image.fileName,
        kind: 'image',
      },
      (requestKey) => sendGroupImage(accountId, groupId, image.blob, image.fileName, requestKey),
    );
    if (props.accountId !== accountId || props.groupId !== groupId) return;
    if (pendingImage.value === image) clearPendingImage();
    status.value = t('viewer.sent');
    emit('sent');
  } catch (error: unknown) {
    if (props.accountId === accountId && props.groupId === groupId)
      status.value = t('viewer.sendFailed', { error: localizedError(error) });
  } finally {
    sendingImage.value = false;
  }
}

function outgoingContent(): string {
  const draft: string = value.value;
  return replyDetails.value ? buildReplyContent(draft, replyDetails.value) : draft;
}

async function submit(): Promise<void> {
  if (!enabled()) return;
  closeMention();
  if (!value.value.trim()) {
    if (pendingImage.value) await sendPendingImage();
    else if (pendingVideo.value) await sendPendingVideo();
    else if (pendingFile.value) await sendPendingFile();
    return;
  }
  if (value.value.length > draftMaxLength.value) {
    status.value = t('viewer.messageTooLong', { max: draftMaxLength.value });
    return;
  }
  const accountId: string | null = props.accountId,
    groupId: string | null = props.groupId,
    target: Message | null = props.replyTo;
  const imageToSend: typeof pendingImage.value = pendingImage.value;
  const videoToSend: typeof pendingVideo.value = pendingVideo.value;
  const fileToSend: typeof pendingFile.value = pendingFile.value;
  const sent: boolean = await send(accountId!, groupId!, props.groupName, outgoingContent());
  if (!sent || props.accountId !== accountId || props.groupId !== groupId) return;
  if (props.replyTo === target && !value.value) emit('cancel-reply');
  emit('sent');
  if (imageToSend && pendingImage.value === imageToSend) {
    await sendPendingImage();
  } else if (videoToSend && pendingVideo.value === videoToSend) {
    await sendPendingVideo();
  } else if (fileToSend && pendingFile.value === fileToSend) {
    await sendPendingFile();
  }
}

// ── Emoji picker ──────────────────────────────────────────────────────────
const showEmojiPicker = ref<boolean>(false);

function toggleEmojiPicker(): void {
  showEmojiPicker.value = !showEmojiPicker.value;
}

function insertEmoji(code: string): void {
  const ta: HTMLTextAreaElement | null = textareaRef.value;
  const start: number = ta?.selectionStart ?? value.value.length;
  const end: number = ta?.selectionEnd ?? value.value.length;
  showEmojiPicker.value = false;
  insertDraftText(`[${code}]`, start, end);
}

function closeEmojiPicker(): void {
  showEmojiPicker.value = false;
}

// ── Video upload ──────────────────────────────────────────────────────────

async function sendPendingVideo(): Promise<void> {
  if (
    !pendingVideo.value ||
    !pendingVideoMetadata.value ||
    !props.accountId ||
    !props.groupId ||
    sendingVideo.value
  )
    return;
  sendingVideo.value = true;
  status.value = t('viewer.sendingVideo');
  const video: typeof pendingVideo.value = pendingVideo.value,
    metadata: typeof pendingVideoMetadata.value = pendingVideoMetadata.value;
  const accountId: string = props.accountId,
    groupId: string = props.groupId;
  try {
    await outbox.send(
      {
        accountId,
        groupId,
        groupName: props.groupName,
        content: '',
        file: video,
        fileName: video.name,
        kind: 'video',
      },
      (requestKey) => sendGroupVideo(accountId, groupId, video, metadata, requestKey),
    );
    if (props.accountId !== accountId || props.groupId !== groupId) return;
    if (pendingVideo.value === video) clearPendingVideo();
    emit('sent');
    status.value = t('viewer.videoSent');
  } catch (error: unknown) {
    if (props.accountId === accountId && props.groupId === groupId)
      status.value = t('viewer.videoSendFailed', { error: localizedError(error) });
  } finally {
    sendingVideo.value = false;
  }
}

// ── Generic file upload ───────────────────────────────────────────────────

async function sendPendingFile(): Promise<void> {
  if (!enabled() || !pendingFile.value || sendingFile.value || !props.accountId || !props.groupId) return;
  sendingFile.value = true;
  status.value = t('viewer.sendingFile');
  const file: File = pendingFile.value;
  const accountId: string = props.accountId;
  const groupId: string = props.groupId;
  try {
    await outbox.send(
      {
        accountId,
        groupId,
        groupName: props.groupName,
        content: '',
        file,
        fileName: file.name || 'file',
        kind: 'file',
      },
      (requestKey) => sendGroupFile(accountId, groupId, file, requestKey),
    );
    if (props.accountId !== accountId || props.groupId !== groupId) return;
    if (pendingFile.value === file) clearPendingFile();
    emit('sent');
    status.value = t('viewer.fileSent');
  } catch (error: unknown) {
    if (props.accountId === accountId && props.groupId === groupId)
      status.value = t('viewer.fileSendFailed', { error: localizedError(error) });
  } finally {
    sendingFile.value = false;
  }
}
</script>

<template>
  <form
    class="composer"
    :class="{ 'is-dragging-file': isDraggingFile }"
    @submit.prevent="submit"
    @dragenter.prevent="onDragEnter"
    @dragover.prevent="onDragOver"
    @dragleave="onDragLeave"
    @drop.prevent="onDrop"
  >
    <div v-if="isDraggingFile" class="drop-overlay" aria-live="polite">
      {{ $t('viewer.dropAttachmentHint') }}
    </div>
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
      >
        ✕
      </button>
    </div>
    <div class="composer-input-wrap">
      <ul
        v-if="mentionQuery !== null && mentionCandidates.length"
        id="composer-mention-list"
        ref="mentionList"
        class="mention-popup"
        role="listbox"
        :aria-label="$t('viewer.mentionMembers')"
      >
        <li
          v-for="(member, index) in mentionCandidates"
          :key="member.uid"
          :id="`composer-mention-${index}`"
          role="option"
          :class="{ 'mention-active': index === mentionIndex }"
          :aria-selected="index === mentionIndex"
          @mousedown.prevent
          @click="selectMention(member.name)"
          @mouseenter="mentionIndex = index"
        >
          <span class="mention-avatar">{{ member.name.slice(0, 1) }}</span>
          <span class="mention-name">{{ member.name }}</span>
          <small class="mention-uid">{{ member.uid }}</small>
        </li>
      </ul>
      <div v-else-if="mentionQuery !== null" class="mention-popup mention-status" role="status">
        {{ $t(mentionStatusLabels[mentionState]) }}
      </div>
      <textarea
        ref="textareaRef"
        v-model="value"
        :disabled="!enabled()"
        :maxlength="draftMaxLength"
        :placeholder="enabled() ? $t('viewer.sendTo', { group: groupName }) : $t('viewer.selectGroupToSend')"
        aria-autocomplete="list"
        :aria-controls="mentionCandidates.length ? 'composer-mention-list' : undefined"
        :aria-activedescendant="mentionCandidates.length ? `composer-mention-${mentionIndex}` : undefined"
        @paste="onPaste"
        @input="refreshMention"
        @click="refreshMention"
        @selectionchange="mentionQuery !== null && refreshMention()"
        @blur="closeMention"
        @keydown="onKeydown"
      />
      <div v-if="pendingImage" class="composer-image-preview">
        <img :src="pendingImage.previewUrl" alt="pending image" />
        <div class="composer-image-actions">
          <button type="button" class="image-send" :disabled="sendingImage" @click="sendPendingImage">
            {{ sendingImage ? $t('viewer.sendingImage') : $t('viewer.sendImage') }}
          </button>
          <button type="button" class="image-cancel" :disabled="sendingImage" @click="clearPendingImage">
            ✕
          </button>
        </div>
      </div>
      <div v-if="pendingVideo" class="composer-image-preview">
        <div class="video-placeholder">
          🎬 {{ pendingVideo.name }} ({{ Math.round(pendingVideo.size / 1024 / 1024) }}MB)
        </div>
        <div class="composer-image-actions">
          <button type="button" class="image-send" :disabled="sendingVideo" @click="sendPendingVideo">
            {{ sendingVideo ? $t('viewer.sendingVideo') : $t('viewer.sendVideo') }}
          </button>
          <button type="button" class="image-cancel" :disabled="sendingVideo" @click="clearPendingVideo">
            ✕
          </button>
        </div>
      </div>
      <div v-if="pendingFile" class="composer-image-preview composer-file-preview">
        <span class="composer-file-badge">{{ fileExtBadge(pendingFile.name || 'file') }}</span>
        <div class="composer-file-meta">
          <span class="composer-file-name">{{ pendingFile.name || 'file' }}</span>
          <small class="composer-file-size">{{ formatBytes(pendingFile.size) }}</small>
        </div>
        <div class="composer-image-actions">
          <button type="button" class="image-send" :disabled="sendingFile" @click="sendPendingFile">
            {{ sendingFile ? $t('viewer.sendingFile') : $t('viewer.sendFile') }}
          </button>
          <button type="button" class="image-cancel" :disabled="sendingFile" @click="clearPendingFile">
            ✕
          </button>
        </div>
      </div>
    </div>
    <div class="composer-actions">
      <div class="composer-meta">
        <span class="composer-status">{{ status }}</span>
        <span
          v-if="showCharCount"
          class="composer-char-count"
          :class="{
            'is-warn': charCountState === 'warn',
            'is-limit': charCountState === 'limit',
          }"
          >{{ value.length }} / {{ draftMaxLength }}</span
        >
      </div>
      <div class="composer-buttons">
        <input
          ref="fileInputRef"
          type="file"
          accept="image/*"
          class="composer-file-input"
          @change="onPickImage"
        />
        <input
          ref="videoInputRef"
          type="file"
          accept="video/mp4,.mp4"
          class="composer-file-input"
          @change="onPickVideo"
        />
        <input
          ref="attachmentFileInputRef"
          type="file"
          class="composer-file-input"
          @change="onPickFile"
        />
        <button
          type="button"
          class="emoji-pick"
          :disabled="!enabled() || sending"
          :title="$t('viewer.insertEmoji')"
          @click="toggleEmojiPicker"
        >
          <svg
            viewBox="0 0 24 24"
            width="18"
            height="18"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
          >
            <circle cx="12" cy="12" r="9" />
            <path d="M8 14s1.5 2 4 2 4-2 4-2" />
            <circle cx="8.5" cy="10" r="0.8" fill="currentColor" />
            <circle cx="15.5" cy="10" r="0.8" fill="currentColor" />
          </svg>
        </button>
        <button
          type="button"
          class="image-pick"
          :disabled="!enabled() || sending"
          :title="$t('viewer.attachImage')"
          @click="fileInputRef?.click()"
        >
          <svg
            viewBox="0 0 24 24"
            width="18"
            height="18"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
          >
            <rect x="3" y="3" width="18" height="18" rx="3" />
            <circle cx="8.5" cy="8.5" r="1.8" />
            <path d="M21 15l-4.5-4.5L8 19" />
          </svg>
        </button>
        <button
          type="button"
          class="image-pick"
          :disabled="!enabled() || sending"
          :title="$t('viewer.attachVideo')"
          @click="videoInputRef?.click()"
        >
          <svg
            viewBox="0 0 24 24"
            width="18"
            height="18"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
          >
            <rect x="3" y="6" width="13" height="12" rx="2" />
            <path d="M16 10l5-3v10l-5-3" />
          </svg>
        </button>
        <button
          type="button"
          class="image-pick file-pick"
          :disabled="!enabled() || sending"
          :title="$t('viewer.attachFile')"
          :aria-label="$t('viewer.attachFile')"
          @click="attachmentFileInputRef?.click()"
        >
          <svg
            viewBox="0 0 24 24"
            width="18"
            height="18"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path
              d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"
            />
          </svg>
        </button>
        <button
          class="send-button"
          type="submit"
          :disabled="
            !enabled() ||
            sending ||
            (!value.trim() &&
              (!pendingImage || sendingImage) &&
              (!pendingVideo || sendingVideo) &&
              (!pendingFile || sendingFile))
          "
        >
          {{ $t('viewer.send') }}
        </button>
      </div>
    </div>
    <WeiboEmojiPicker
      :open="showEmojiPicker"
      :account-id="accountId"
      @select="insertEmoji"
      @close="closeEmojiPicker"
      @sync-status="
        (msg) => {
          status = msg;
        }
      "
    />
  </form>
</template>

<style scoped>
.composer {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  gap: 8px;
  padding: 12px 20px 14px;
  border-top: 1px solid var(--color-line);
  background: var(--color-wash);
}

.composer.is-dragging-file {
  box-shadow: inset 0 0 0 2px var(--color-accent);
}

.drop-overlay {
  position: absolute;
  inset: 6px;
  z-index: 25;
  display: grid;
  place-items: center;
  border: 1.5px dashed var(--color-accent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--color-panel) 92%, transparent);
  color: var(--color-accent);
  font-size: 13px;
  font-weight: 600;
  pointer-events: none;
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

/* @mention picker */
.composer-input-wrap {
  position: relative;
}

.mention-popup {
  position: absolute;
  z-index: 20;
  bottom: calc(100% + 4px);
  left: 0;
  right: 0;
  max-height: 220px;
  overflow-y: auto;
  margin: 0;
  padding: 4px;
  list-style: none;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-panel);
  box-shadow: 0 8px 24px rgb(0 0 0 / 12%);
}

.mention-status,
.mention-uid {
  color: var(--color-muted);
  font-size: 12px;
}

.mention-uid {
  flex-shrink: 0;
}

.mention-status {
  padding: 8px 12px;
}

.mention-popup li {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 13px;
  color: var(--color-ink);
}

.mention-popup li:hover,
.mention-popup li.mention-active {
  background: color-mix(in srgb, var(--color-accent) 10%, transparent);
}

.mention-avatar {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--color-wash);
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 600;
}

.mention-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

textarea {
  width: 100%;
  min-height: 70px;
  resize: vertical;
  border: 1px solid var(--color-line);
  border-radius: 12px;
  padding: 10px 13px;
  outline: none;
  background: var(--color-panel);
  color: var(--color-ink);
  line-height: 1.6;
  box-shadow: var(--shadow-card);
  transition:
    border-color 140ms ease,
    box-shadow 140ms ease;
}

textarea:focus {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px var(--color-accent-soft);
}

textarea:disabled {
  background: var(--color-wash);
  cursor: not-allowed;
}

.composer-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.composer-buttons {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.composer-file-input {
  display: none;
}

.image-pick {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-muted);
  cursor: pointer;
}

.image-pick:hover:not(:disabled) {
  color: var(--color-ink);
  border-color: var(--color-accent);
}

.image-pick:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.emoji-pick {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-muted);
  cursor: pointer;
  transition:
    border-color 140ms ease,
    color 140ms ease;
}

.emoji-pick:hover:not(:disabled) {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.emoji-pick:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.video-placeholder {
  font-size: 12px;
  color: var(--color-muted);
  padding: 10px 14px;
}

.composer-file-preview {
  justify-content: space-between;
}

.composer-file-badge {
  flex: 0 0 auto;
  padding: 4px 8px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--color-accent) 14%, transparent);
  color: var(--color-accent);
  font-family: var(--font-family-mono);
  font-size: 11px;
  font-weight: 700;
}

.composer-file-meta {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  gap: 2px;
}

.composer-file-name {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--color-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composer-file-size {
  font-size: 11px;
  color: var(--color-muted);
}

.composer-image-preview {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-surface);
}

.composer-image-preview img {
  max-width: 140px;
  max-height: 140px;
  border-radius: 6px;
  object-fit: contain;
}

.composer-image-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.image-send {
  border: none;
  border-radius: 7px;
  padding: 6px 14px;
  background: var(--color-accent);
  color: white;
  font-weight: 500;
  font-size: 12px;
  cursor: pointer;
}

.image-send:disabled {
  opacity: 0.5;
  cursor: wait;
}

.image-cancel {
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--color-muted);
  cursor: pointer;
  font-size: 12px;
}

.image-cancel:hover:not(:disabled) {
  background: color-mix(in srgb, var(--color-ink) 8%, transparent);
  color: var(--color-ink);
}

.image-cancel:disabled {
  cursor: not-allowed;
  opacity: 0.4;
}

.composer-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.composer-status {
  overflow-wrap: anywhere;
  color: var(--color-muted);
  font-size: 11.5px;
}

.composer-char-count {
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.composer-char-count.is-warn {
  color: var(--color-warn, #c48828);
}

.composer-char-count.is-limit {
  color: var(--color-danger);
  font-weight: 600;
}

.send-button {
  border: none;
  border-radius: 8px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  padding: 7px 20px;
  font-weight: 600;
  font-size: 13px;
  transition:
    background-color 140ms ease,
    opacity 140ms ease;
}

.send-button:hover:not(:disabled) {
  background: var(--color-accent-h);
}
.send-button:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
</style>
