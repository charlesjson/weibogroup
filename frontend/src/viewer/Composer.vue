<script setup lang="ts">
import { computed, ref, watch, onUnmounted, inject } from 'vue';
import { outboxKey } from '../composables/useOutbox';
import { useComposer } from '../composables/useComposer';
import { useI18n } from 'vue-i18n';
import { MAX_MESSAGE_CONTENT_LENGTH, type Message, type UserProfile } from '../types';
import { listGroupMembers } from '../api/accounts';
import { sendGroupMessage, sendGroupImage, sendGroupVideo, type VideoMetadata } from '../api/messages';
import { weiboEmojiList } from '../utils/weibo-emoji';
import { localizedError } from '../utils/api';
import { buildReplyContent, replyDraftLimit, replyTargetDetails } from '../utils/messageReply';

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

const outbox = inject(outboxKey)!;
const { value, sending, status, send } = useComposer(
  (accountId, groupId, content) => {
    const target = props.replyTo;
    const draft = value.value;
    const quote =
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
      async () => {
        const result = await sendGroupMessage(accountId, groupId, content);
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
const { t, locale } = useI18n({ useScope: 'global' });
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const enabled = () => Boolean(props.accountId && props.groupId);
const replyDetails = computed(() =>
  props.replyTo
    ? replyTargetDetails(props.replyTo, t('viewer.replyMediaFallback'), t('viewer.replyImageFallback'))
    : null,
);
const replySender = computed(() => replyDetails.value?.sender || t('common.unknownSender'));
const replyPreview = computed(() => replyDetails.value?.quotedContent || t('viewer.replyMediaFallback'));
const draftMaxLength = computed(() =>
  replyDetails.value ? replyDraftLimit(replyDetails.value) : MAX_MESSAGE_CONTENT_LENGTH,
);

watch(
  [() => props.accountId, () => props.groupId, () => props.groupName, locale],
  () => {
    status.value = enabled() ? t('viewer.sendTo', { group: props.groupName }) : t('viewer.textOnly');
  },
  { immediate: true },
);

// ── @mention picker ──────────────────────────────────────────────────────
// Weibo group chat has no dedicated mention field: an @mention travels as
// plain "@昵称" text inside the message content. This picker only helps the
// user insert that text; the send payload stays unchanged.
const MEMBER_FETCH_LIMIT = 2000;
const MENTION_QUERY_PATTERN = /(?:^|\s)@([^\s@]*)$/u;

const memberCache = new Map<string, UserProfile[]>();
const mentionQuery = ref('');
const mentionActive = ref(false);
const mentionIndex = ref(0);
const mentionMembers = ref<UserProfile[]>([]);
let memberLoadToken = 0;

watch([() => props.accountId, () => props.groupId], () => {
  memberLoadToken += 1;
  mentionQuery.value = '';
  mentionActive.value = false;
  mentionIndex.value = 0;
  mentionMembers.value = [];
});

const mentionCandidates = computed(() => {
  if (!mentionActive.value) return [];
  const q = mentionQuery.value.trim().toLocaleLowerCase();
  const named = mentionMembers.value.filter((m) => m.screenName && m.screenName.trim());
  if (!q) return named;
  return named.filter((m) => m.screenName!.toLocaleLowerCase().includes(q));
});

async function loadMembers(): Promise<void> {
  const accountId = props.accountId;
  const groupId = props.groupId;
  if (!accountId || !groupId) return;
  const token = ++memberLoadToken;
  const cacheKey = `${accountId}\0${groupId}`;
  if (memberCache.has(cacheKey)) {
    if (token === memberLoadToken && accountId === props.accountId && groupId === props.groupId) {
      mentionMembers.value = memberCache.get(cacheKey)!;
    }
    return;
  }
  try {
    const params = new URLSearchParams({ limit: String(MEMBER_FETCH_LIMIT) });
    const { members } = await listGroupMembers(accountId, groupId, params);
    memberCache.set(cacheKey, members);
    if (token === memberLoadToken && accountId === props.accountId && groupId === props.groupId) {
      mentionMembers.value = members;
    }
  } catch {
    if (token === memberLoadToken && accountId === props.accountId && groupId === props.groupId) {
      mentionMembers.value = [];
    }
  }
}

function currentMentionMatch(text: string, caret: number): RegExpMatchArray | null {
  const before = text.slice(0, caret);
  const match = before.match(MENTION_QUERY_PATTERN);
  if (!match) return null;
  return match;
}

function refreshMention(text: string, caret: number): void {
  const match = currentMentionMatch(text, caret);
  if (!match) {
    mentionActive.value = false;
    mentionQuery.value = '';
    return;
  }
  mentionQuery.value = match[1] ?? '';
  mentionActive.value = true;
  mentionIndex.value = 0;
  if (mentionMembers.value.length === 0) {
    void loadMembers();
  }
}

function insertMention(name: string): void {
  const el = textareaRef.value;
  if (!el) return;
  const caret = el.selectionStart;
  const before = value.value.slice(0, caret);
  const after = value.value.slice(el.selectionEnd);
  const match = before.match(MENTION_QUERY_PATTERN);
  if (!match) {
    mentionActive.value = false;
    return;
  }
  const prefix = before.slice(0, match.index);
  const replacement = `@${name} `;
  const next = `${prefix}${replacement}${after}`;
  value.value = next;
  mentionActive.value = false;
  mentionQuery.value = '';
  // Restore the caret just after the inserted mention.
  const caretAfter = prefix.length + replacement.length;
  requestAnimationFrame(() => {
    el.focus();
    el.setSelectionRange(caretAfter, caretAfter);
  });
}

function onInput(event: Event): void {
  const el = event.target as HTMLTextAreaElement;
  refreshMention(el.value, el.selectionStart ?? el.value.length);
}

function onKeydown(event: KeyboardEvent): void {
  if (mentionActive.value && mentionCandidates.value.length > 0) {
    const candidates = mentionCandidates.value;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      mentionIndex.value = (mentionIndex.value + delta + candidates.length) % candidates.length;
      return;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      insertMention(candidates[mentionIndex.value]!.screenName!);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      mentionActive.value = false;
      mentionQuery.value = '';
      return;
    }
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    void submit();
  }
}

function focus(): void {
  textareaRef.value?.focus();
}

defineExpose({ focus });

// ── image attach & send ──────────────────────────────────────────────────
// Sending an image mirrors the Weibo webchat flow: the backend uploads the
// image (getting a fid) and then sends it with media_type=1. This UI only
// collects the local file, previews it, and calls sendGroupImage.
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const pendingImage = ref<{ blob: Blob; fileName: string; previewUrl: string } | null>(null);
const sendingImage = ref(false);
const fileInputRef = ref<HTMLInputElement | null>(null);

function onPickImage(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  if (file.size > MAX_IMAGE_BYTES) {
    status.value = t('viewer.imageTooLarge', { max: Math.floor(MAX_IMAGE_BYTES / 1024 / 1024) });
    return;
  }
  if (!file.type.startsWith('image/')) {
    status.value = t('viewer.imageTypeInvalid');
    return;
  }
  clearPendingImage();
  pendingImage.value = {
    blob: file,
    fileName: file.name,
    previewUrl: URL.createObjectURL(file),
  };
  input.value = '';
}

function clearPendingImage(): void {
  if (pendingImage.value) URL.revokeObjectURL(pendingImage.value.previewUrl);
  pendingImage.value = null;
}

async function sendPendingImage(): Promise<void> {
  if (!enabled() || !pendingImage.value || sendingImage.value || !props.accountId || !props.groupId) return;
  sendingImage.value = true;
  status.value = t('viewer.sendingImage');
  const image = pendingImage.value;
  const accountId = props.accountId,
    groupId = props.groupId;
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
      () => sendGroupImage(accountId, groupId, image.blob, image.fileName),
    );
    if (props.accountId !== accountId || props.groupId !== groupId) return;
    if (pendingImage.value === image) clearPendingImage();
    status.value = t('viewer.sent');
    emit('sent');
  } catch (error) {
    if (props.accountId === accountId && props.groupId === groupId)
      status.value = t('viewer.sendFailed', { error: localizedError(error) });
  } finally {
    sendingImage.value = false;
  }
}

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
  const accountId = props.accountId,
    groupId = props.groupId,
    target = props.replyTo;
  const sent = await send(accountId!, groupId!, props.groupName, outgoingContent());
  if (!sent || props.accountId !== accountId || props.groupId !== groupId) return;
  if (props.replyTo === target && !value.value) emit('cancel-reply');
  emit('sent');
}

onUnmounted(() => {
  clearPendingImage();
});

// ── Emoji picker ──────────────────────────────────────────────────────────
const emojiList = weiboEmojiList();
const showEmojiPicker = ref(false);

function toggleEmojiPicker(): void {
  showEmojiPicker.value = !showEmojiPicker.value;
}

function insertEmoji(code: string): void {
  const ta = textareaRef.value;
  if (!ta) {
    value.value += `[${code}]`;
    return;
  }
  const start: number = ta.selectionStart ?? value.value.length;
  const end: number = ta.selectionEnd ?? value.value.length;
  const insert: string = `[${code}]`;
  value.value = value.value.slice(0, start) + insert + value.value.slice(end);
  showEmojiPicker.value = false;
  void nextTickFocus(ta, start + insert.length);
}

function closeEmojiPicker(): void {
  showEmojiPicker.value = false;
}

// ── Video upload ──────────────────────────────────────────────────────────
const videoInputRef = ref<HTMLInputElement | null>(null);
const pendingVideo = ref<File | null>(null);
const pendingVideoMetadata = ref<VideoMetadata | null>(null);
const sendingVideo = ref(false);

function readVideoMetadata(file: File): Promise<VideoMetadata> {
  return new Promise((resolve, reject): void => {
    const video: HTMLVideoElement = document.createElement('video');
    const url: string = URL.createObjectURL(file);
    video.preload = 'metadata';
    video.onloadedmetadata = (): void => {
      const metadata: VideoMetadata = {
        width: video.videoWidth,
        height: video.videoHeight,
        duration: video.duration,
      };
      URL.revokeObjectURL(url);
      resolve(metadata);
    };
    video.onerror = (): void => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not read MP4 metadata'));
    };
    video.src = url;
  });
}

async function onPickVideo(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file: File | undefined = input.files?.[0];
  if (!file) return;
  input.value = '';
  if (file.type !== 'video/mp4' || !file.name.toLowerCase().endsWith('.mp4')) {
    status.value = t('viewer.invalidVideoFile');
    return;
  }
  if (file.size >= 100 * 1024 * 1024) {
    status.value = t('viewer.videoTooLarge');
    return;
  }
  try {
    const metadata: VideoMetadata = await readVideoMetadata(file);
    if (!Number.isFinite(metadata.duration) || metadata.duration >= 300) {
      status.value = t('viewer.videoTooLong');
      return;
    }
    pendingVideo.value = file;
    pendingVideoMetadata.value = metadata;
  } catch {
    status.value = t('viewer.invalidVideoFile');
  }
}

function clearPendingVideo(): void {
  pendingVideo.value = null;
  pendingVideoMetadata.value = null;
}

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
  const video = pendingVideo.value,
    metadata = pendingVideoMetadata.value;
  const accountId = props.accountId,
    groupId = props.groupId;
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
      () => sendGroupVideo(accountId, groupId, video, metadata),
    );
    if (props.accountId !== accountId || props.groupId !== groupId) return;
    if (pendingVideo.value === video) clearPendingVideo();
    emit('sent');
    status.value = t('viewer.videoSent');
  } catch (error) {
    if (props.accountId === accountId && props.groupId === groupId)
      status.value = t('viewer.videoSendFailed', { error: localizedError(error) });
  } finally {
    sendingVideo.value = false;
  }
}

function nextTickFocus(el: HTMLTextAreaElement, pos: number): void {
  requestAnimationFrame((): void => {
    el.focus();
    el.setSelectionRange(pos, pos);
  });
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
      >
        ✕
      </button>
    </div>
    <div class="composer-input-wrap">
      <ul v-if="mentionActive && mentionCandidates.length" class="mention-popup" role="listbox">
        <li
          v-for="(member, index) in mentionCandidates"
          :key="member.uid"
          role="option"
          :class="{ 'mention-active': index === mentionIndex }"
          :aria-selected="index === mentionIndex"
          @mousedown.prevent="insertMention(member.screenName!)"
          @mouseenter="mentionIndex = index"
        >
          <span class="mention-avatar">{{ member.screenName?.slice(0, 1) ?? '?' }}</span>
          <span class="mention-name">{{ member.screenName }}</span>
        </li>
      </ul>
      <textarea
        ref="textareaRef"
        v-model="value"
        :disabled="!enabled()"
        :maxlength="draftMaxLength"
        :placeholder="enabled() ? $t('viewer.sendTo', { group: groupName }) : $t('viewer.selectGroupToSend')"
        @input="onInput"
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
    </div>
    <div class="composer-actions">
      <span class="composer-status">{{ status }}</span>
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
        <button class="send-button" type="submit" :disabled="!enabled() || sending || !value.trim()">
          {{ $t('viewer.send') }}
        </button>
      </div>
    </div>
    <div v-if="showEmojiPicker" class="emoji-picker-overlay" @click.self="closeEmojiPicker">
      <div class="emoji-picker">
        <button
          v-for="item in emojiList"
          :key="item.code"
          type="button"
          class="emoji-item"
          :title="`[${item.code}]`"
          @click="insertEmoji(item.code)"
        >
          <img
            v-if="item.img"
            class="emoji-item-img"
            :src="item.img"
            :alt="`[${item.code}]`"
            loading="lazy"
          />
          <template v-else>{{ item.emoji }}</template>
        </button>
      </div>
    </div>
  </form>
</template>

<style scoped>
.composer {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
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
  border-radius: 8px;
  padding: 8px 12px;
  outline: none;
  background: var(--color-surface);
  color: var(--color-ink);
  line-height: 1.6;
  transition:
    border-color 140ms ease,
    box-shadow 140ms ease;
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

.emoji-picker-overlay {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  padding-bottom: 80px;
  background: rgb(0 0 0 / 20%);
}

.emoji-picker {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(36px, 1fr));
  gap: 2px;
  width: min(420px, 90vw);
  max-height: 280px;
  overflow-y: auto;
  padding: 10px;
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-panel);
  box-shadow: 0 -4px 24px rgb(0 0 0 / 12%);
}

.emoji-item {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  font-size: 18px;
  cursor: pointer;
  transition: background 100ms ease;
}

.emoji-item-img {
  width: 28px;
  height: 28px;
  object-fit: contain;
}

.emoji-item:hover {
  background: var(--color-accent-soft);
}

.video-placeholder {
  font-size: 12px;
  color: var(--color-muted);
  padding: 10px 14px;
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

.composer-status {
  overflow-wrap: anywhere;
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

.send-button:hover:not(:disabled) {
  opacity: 0.85;
}
.send-button:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
</style>
