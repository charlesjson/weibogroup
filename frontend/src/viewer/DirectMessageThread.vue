<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import AssetRenderer from './AssetRenderer.vue';
import ActionIcon from '../components/ActionIcon.vue';
import WeiboContentSegments from './WeiboContentSegments.vue';
import WeiboEmojiPicker from './WeiboEmojiPicker.vue';
import {
  sendDirectMessage,
  sendDirectMessageFile,
  sendDirectMessageImage,
  sendDirectMessageVideo,
} from '../api/messages';
import { localizedError } from '../utils/api';
import { fallbackAvatar, formatBytes, formatDay, formatTime, localDayKey } from '../utils/format';
import { fileExtBadge } from '../utils/clipboard';
import { useAttachments } from '../composables/useAttachments';
import { proxiedAvatarUrl } from '../utils/assets';
import { highlightWeiboSegments, type HighlightedWeiboSegment } from '../utils/search-highlights';
import type { DirectMessageContact, DirectMessageItem, Message } from '../types';

const props = defineProps<{
  accountId: string;
  contact: DirectMessageContact;
  messages: DirectMessageItem[];
  loading: boolean;
  error: string;
  nextMaxId: string | null;
  canBackfill: boolean;
  selfUid: string | null;
  accountOnline?: boolean;
  searchQuery: string;
  pinned?: boolean;
  blocked?: boolean;
  pinBusy?: boolean;
  blockBusy?: boolean;
}>();

const emit = defineEmits<{
  (e: 'load-more', backfill: boolean): void;
  (e: 'search', query: string): void;
  (e: 'sent'): void;
  (e: 'rescan'): void;
  (e: 'message-context-menu', event: MouseEvent, message: DirectMessageItem, outgoing: boolean): void;
  (e: 'toggle-pin'): void;
  (e: 'toggle-block'): void;
}>();

const { locale, t } = useI18n({ useScope: 'global' });

const listRef = ref<HTMLElement | null>(null);
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const filterInput = ref<string>(props.searchQuery);
const draft = ref<string>('');
const sending = ref<boolean>(false);
const sendError = ref<string>('');
const fileInputRef = ref<HTMLInputElement | null>(null);
const videoInputRef = ref<HTMLInputElement | null>(null);
const fileUploadInputRef = ref<HTMLInputElement | null>(null);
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
  onError: (msg) => {
    sendError.value = msg;
  },
  onClearError: () => {
    sendError.value = '';
  },
  t,
});

// ── Emoji picker ──────────────────────────────────────────────────────────
const showEmojiPicker = ref<boolean>(false);

function toggleEmojiPicker(): void {
  showEmojiPicker.value = !showEmojiPicker.value;
}

function closeEmojiPicker(): void {
  showEmojiPicker.value = false;
}

function insertEmoji(code: string): void {
  const ta: HTMLTextAreaElement | null = textareaRef.value;
  const start: number = ta?.selectionStart ?? draft.value.length;
  const end: number = ta?.selectionEnd ?? draft.value.length;
  const insert = `[${code}]`;
  const next = draft.value.slice(0, start) + insert + draft.value.slice(end);
  if (next.length <= 2000) {
    draft.value = next;
    const caret = start + insert.length;
    void nextTick(() => {
      ta?.focus();
      ta?.setSelectionRange(caret, caret);
    });
  }
  showEmojiPicker.value = false;
}

watch(
  () => props.searchQuery,
  (q) => {
    filterInput.value = q;
  },
);

watch(
  () => [props.accountId, props.contact.uid],
  () => {
    resetAttachments();
    closeEmojiPicker();
    draft.value = '';
    sendError.value = '';
  },
);

watch(
  () => props.messages.length,
  async (len, prevLen) => {
    if (len > (prevLen ?? 0) && prevLen === 0) {
      await nextTick();
      scrollToBottom();
    }
  },
);

function scrollToBottom(): void {
  const el: HTMLElement | null = listRef.value;
  if (!el) return;
  el.scrollTop = el.scrollHeight;
}

interface DirectMessageRow {
  msg: DirectMessageItem;
  outgoing: boolean;
  dateDivider: string;
  segments: HighlightedWeiboSegment[];
  assetMessage: Message | null;
  avatarSrc: string;
}

const dmRows = computed<DirectMessageRow[]>(() => {
  void locale.value;
  const list: DirectMessageItem[] = props.messages;
  const rows: DirectMessageRow[] = new Array(list.length);
  const contactUid: string = String(props.contact.uid);
  const selfUid: string | null = props.selfUid ? String(props.selfUid) : null;
  const contactFallbackAvatar: string = fallbackAvatar(props.contact.screenName);
  let prevDayKey: string = '';

  for (let i: number = 0; i < list.length; i++) {
    const msg: DirectMessageItem = list[i];
    const outgoing: boolean = selfUid
      ? String(msg.senderUid) === selfUid
      : String(msg.senderUid) !== contactUid;
    const dayKey: string = msg.messageTime ? localDayKey(msg.messageTime) : '';
    const dateDivider: string =
      dayKey && (i === 0 || dayKey !== prevDayKey) ? formatDay(msg.messageTime) : '';
    prevDayKey = dayKey;

    rows[i] = {
      msg,
      outgoing,
      dateDivider,
      segments: msg.content ? highlightWeiboSegments(msg.content, undefined) : [],
      assetMessage: msg.assets?.length
        ? {
            accountId: props.accountId,
            groupId: `dm:${props.contact.uid}`,
            messageId: msg.messageId,
            senderUid: msg.senderUid,
            senderName: msg.senderName,
            content: msg.content,
            messageTime: msg.messageTime,
            mediaType: msg.mediaType ?? 0,
            assets: msg.assets,
          }
        : null,
      avatarSrc: outgoing
        ? ''
        : proxiedAvatarUrl(props.accountId, msg.senderAvatarUrl || props.contact.avatarUrl) ||
          contactFallbackAvatar,
    };
  }
  return rows;
});

async function submit(): Promise<void> {
  if (sending.value) return;
  const text = draft.value.trim();
  const image = pendingImage.value;
  const video = pendingVideo.value;
  const videoMeta = pendingVideoMetadata.value;
  const file = pendingFile.value;
  if (!text && !image && !video && !file) return;
  sending.value = true;
  sendError.value = '';
  const targetAccount = props.accountId;
  const targetUid = props.contact.uid;
  const sameThread = (): boolean =>
    props.accountId === targetAccount && props.contact.uid === targetUid;
  let sentAny = false;
  try {
    if (text) {
      await sendDirectMessage(targetAccount, targetUid, text);
      sentAny = true;
      if (sameThread()) {
        draft.value = '';
      }
    }
    if (image && sameThread()) {
      await sendDirectMessageImage(targetAccount, targetUid, image.blob, image.fileName);
      sentAny = true;
      if (pendingImage.value === image) clearPendingImage();
    } else if (video && videoMeta && sameThread()) {
      await sendDirectMessageVideo(targetAccount, targetUid, video, videoMeta);
      sentAny = true;
      if (pendingVideo.value === video) clearPendingVideo();
    } else if (file && sameThread()) {
      await sendDirectMessageFile(targetAccount, targetUid, file);
      sentAny = true;
      if (pendingFile.value === file) clearPendingFile();
    }
    if (sameThread() && sentAny) {
      emit('sent');
      await nextTick();
      if (sameThread()) scrollToBottom();
    }
  } catch (err: unknown) {
    if (sameThread()) {
      if (sentAny) emit('sent');
      sendError.value = t('viewer.dmFailed', { error: localizedError(err) });
    }
  } finally {
    sending.value = false;
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void submit();
  }
}

function submitSearch(): void {
  emit('search', filterInput.value.trim());
}

function clearSearch(): void {
  filterInput.value = '';
  emit('search', '');
}
</script>

<template>
  <div class="dm-thread">
    <div class="dm-toolbar">
      <div class="dm-toolbar-badges">
        <span v-if="contact.isUnfollowed" class="dm-unfollowed-pill">
          {{ $t('viewer.dmUnfollowedPeer') }}
        </span>
        <span v-if="pinned" class="dm-status-pill dm-pinned-pill">
          📌 {{ $t('viewer.pinnedBadge') }}
        </span>
        <span v-if="blocked" class="dm-status-pill dm-blocked-pill">
          {{ $t('viewer.dmBlockedBadge') }}
        </span>
      </div>
      <form class="dm-search-form" @submit.prevent="submitSearch">
        <input
          v-model="filterInput"
          type="search"
          class="dm-search-input"
          :placeholder="$t('viewer.dmSearchPlaceholder')"
          :aria-label="$t('viewer.dmSearchPlaceholder')"
        />
        <button v-if="filterInput || searchQuery" type="button" class="dm-toolbar-btn" @click="clearSearch">
          {{ $t('common.close') }}
        </button>
      </form>
      <div class="dm-history-actions">
        <button
          type="button"
          class="dm-toolbar-btn dm-pin-btn"
          :class="{ active: pinned }"
          :disabled="pinBusy"
          @click="emit('toggle-pin')"
        >
          {{ pinned ? $t('viewer.unpinConversation') : $t('viewer.pinConversation') }}
        </button>
        <button
          type="button"
          class="dm-toolbar-btn dm-block-btn"
          :class="{ danger: !blocked, active: blocked }"
          :disabled="blockBusy"
          @click="emit('toggle-block')"
        >
          {{ blocked ? $t('viewer.dmUnblockUser') : $t('viewer.dmBlockUser') }}
        </button>
        <button
          v-if="nextMaxId"
          type="button"
          class="dm-toolbar-btn"
          :disabled="loading"
          @click="emit('load-more', false)"
        >
          {{ $t('viewer.dmLoadOlder') }}
        </button>
        <button
          v-else-if="canBackfill"
          type="button"
          class="dm-toolbar-btn"
          :disabled="loading"
          @click="emit('load-more', true)"
        >
          {{ $t('viewer.dmSyncOlder') }}
        </button>
      </div>
    </div>

    <div ref="listRef" class="dm-messages">
      <div v-if="error" class="dm-empty error">{{ error }}</div>
      <div v-else-if="loading && !messages.length" class="dm-empty">{{ $t('common.loading') }}</div>
      <div v-else-if="!messages.length" class="dm-empty">{{ $t('viewer.dmNoMessages') }}</div>

      <template v-for="row in dmRows" :key="row.msg.messageId">
        <div v-if="row.dateDivider" class="dm-date-divider">
          <span>{{ row.dateDivider }}</span>
        </div>
        <div
          :id="`dm-message-${row.msg.messageId}`"
          class="dm-bubble-row"
          :class="{ outgoing: row.outgoing, recalled: row.msg.isRecalled }"
          @contextmenu.prevent="emit('message-context-menu', $event, row.msg, row.outgoing)"
        >
          <img v-if="!row.outgoing" class="dm-peer-avatar" :src="row.avatarSrc" :alt="contact.screenName" />
          <div class="dm-bubble-wrap">
            <div class="dm-bubble-body">
              <div class="dm-bubble" :class="[row.outgoing ? 'out' : 'in', { recalled: row.msg.isRecalled }]">
                <div v-if="row.segments.length" class="dm-text">
                  <WeiboContentSegments :segments="row.segments" :account-id="accountId" />
                </div>
                <AssetRenderer
                  v-if="row.assetMessage && row.msg.assets?.length"
                  :message="row.assetMessage"
                  :assets="row.msg.assets"
                />
                <div v-if="row.msg.isRecalled" class="dm-recalled-badge">{{ $t('viewer.recalled') }}</div>
              </div>
              <button
                type="button"
                class="dm-bubble-more"
                :title="$t('viewer.moreActions')"
                :aria-label="$t('viewer.moreActions')"
                @click.stop="emit('message-context-menu', $event, row.msg, row.outgoing)"
              >
                ⋯
              </button>
            </div>
            <div class="dm-msg-time">{{ formatTime(row.msg.messageTime) }}</div>
          </div>
        </div>
      </template>
    </div>

    <div v-if="accountOnline === false" class="dm-offline-banner" role="alert">
      <span>{{ $t('viewer.accountOfflineWarning') }}</span>
      <button type="button" class="dm-rescan-btn" @click="emit('rescan')">
        <ActionIcon name="rescan" />
        <span>{{ $t('viewer.rescanAccount') }}</span>
      </button>
    </div>

    <form
      class="dm-composer"
      :class="{ 'is-dragging-file': isDraggingFile }"
      @submit.prevent="submit"
      @dragenter.prevent="onDragEnter"
      @dragover.prevent="onDragOver"
      @dragleave="onDragLeave"
      @drop.prevent="onDrop"
    >
      <div v-if="isDraggingFile" class="dm-drop-overlay" aria-live="polite">
        {{ $t('viewer.dropAttachmentHint') }}
      </div>
      <div v-if="pendingImage" class="dm-preview">
        <img :src="pendingImage.previewUrl" :alt="pendingImage.fileName" />
        <button
          type="button"
          class="dm-preview-remove"
          :disabled="sending"
          :aria-label="$t('common.close')"
          @click="clearPendingImage"
        >
          ✕
        </button>
      </div>
      <div v-if="pendingVideo" class="dm-preview dm-video-preview">
        <span class="dm-file-badge">MP4</span>
        <span class="dm-file-meta">
          <span class="dm-file-name">🎬 {{ pendingVideo.name }}</span>
          <small class="dm-file-size">{{ formatBytes(pendingVideo.size) }}</small>
        </span>
        <button
          type="button"
          class="dm-preview-remove"
          :disabled="sending"
          :aria-label="$t('common.close')"
          @click="clearPendingVideo"
        >
          ✕
        </button>
      </div>
      <div v-if="pendingFile" class="dm-preview dm-file-preview">
        <span class="dm-file-badge">{{ fileExtBadge(pendingFile.name || 'file') }}</span>
        <span class="dm-file-meta">
          <span class="dm-file-name">{{ pendingFile.name || 'file' }}</span>
          <small class="dm-file-size">{{ formatBytes(pendingFile.size) }}</small>
        </span>
        <button
          type="button"
          class="dm-preview-remove"
          :disabled="sending"
          :aria-label="$t('common.close')"
          @click="clearPendingFile"
        >
          ✕
        </button>
      </div>
      <div v-if="sendError" class="dm-send-error">{{ sendError }}</div>
      <div class="dm-composer-card">
        <textarea
          ref="textareaRef"
          v-model="draft"
          rows="2"
          maxlength="2000"
          :disabled="sending"
          :placeholder="$t('viewer.dmPlaceholder')"
          @paste="onPaste"
          @keydown="onKeydown"
        ></textarea>
        <div class="dm-composer-bar">
          <div class="dm-composer-tools">
            <input
              ref="fileInputRef"
              type="file"
              accept="image/*"
              class="hidden-file"
              @change="onPickImage"
            />
            <input
              ref="videoInputRef"
              type="file"
              accept="video/mp4,.mp4"
              class="hidden-file"
              @change="onPickVideo"
            />
            <input
              ref="fileUploadInputRef"
              type="file"
              class="hidden-file"
              @change="onPickFile"
            />
            <button
              type="button"
              class="dm-tool-btn dm-emoji-pick"
              :disabled="sending"
              :title="$t('viewer.insertEmoji')"
              :aria-label="$t('viewer.insertEmoji')"
              @click="toggleEmojiPicker"
            >
              <svg
                viewBox="0 0 24 24"
                width="15"
                height="15"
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
              class="dm-tool-btn"
              :disabled="sending"
              :title="$t('viewer.attachImage')"
              :aria-label="$t('viewer.attachImage')"
              @click="fileInputRef?.click()"
            >
              <svg
                viewBox="0 0 24 24"
                width="15"
                height="15"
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
              class="dm-tool-btn dm-video-pick"
              :disabled="sending"
              :title="$t('viewer.attachVideo')"
              :aria-label="$t('viewer.attachVideo')"
              @click="videoInputRef?.click()"
            >
              <svg
                viewBox="0 0 24 24"
                width="15"
                height="15"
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
              class="dm-tool-btn dm-file-pick"
              :disabled="sending"
              :title="$t('viewer.attachFile')"
              :aria-label="$t('viewer.attachFile')"
              @click="fileUploadInputRef?.click()"
            >
              <svg
                viewBox="0 0 24 24"
                width="15"
                height="15"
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
            <span class="dm-hint">{{ $t('viewer.dmTargetBadge', { name: contact.screenName }) }}</span>
          </div>
          <button
            type="submit"
            class="dm-send-btn"
            :disabled="sending || (!draft.trim() && !pendingImage && !pendingVideo && !pendingFile)"
          >
            {{ sending ? $t('viewer.dmSending') : $t('viewer.send') }}
          </button>
        </div>
      </div>
      <WeiboEmojiPicker
        :open="showEmojiPicker"
        :account-id="accountId"
        overlay-class="dm-emoji-picker-overlay"
        @select="insertEmoji"
        @close="closeEmojiPicker"
      />
    </form>
  </div>
</template>

<style scoped>
.dm-thread {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  background: var(--color-panel);
}

.dm-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 18px;
  border-bottom: 1px solid var(--color-line);
  background: var(--color-wash);
}

.dm-search-form {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 200px;
  max-width: 340px;
}

.dm-search-input {
  width: 100%;
  min-width: 0;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-panel);
  color: var(--color-ink);
  padding: 4px 9px;
  font-size: 12px;
  outline: none;
}

.dm-search-input:focus {
  border-color: var(--color-accent);
}

.dm-toolbar-btn {
  padding: 4px 10px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}

.dm-toolbar-btn:hover:not(:disabled) {
  background: var(--color-surface-subtle);
}

.dm-toolbar-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.dm-toolbar-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.dm-history-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.dm-toolbar-btn.active {
  border-color: color-mix(in srgb, var(--color-accent) 45%, var(--color-line));
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.dm-toolbar-btn.danger:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--color-danger) 45%, var(--color-line));
  color: var(--color-danger);
}

.dm-status-pill {
  flex-shrink: 0;
  padding: 3px 9px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}

.dm-pinned-pill {
  border-color: color-mix(in srgb, var(--color-accent) 40%, var(--color-line));
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.dm-blocked-pill {
  border-color: color-mix(in srgb, var(--color-danger) 45%, var(--color-line));
  background: color-mix(in srgb, var(--color-danger) 12%, transparent);
  color: var(--color-danger);
}

.dm-unfollowed-pill {
  flex-shrink: 0;
  padding: 3px 9px;
  border: 1px solid color-mix(in srgb, var(--color-warn) 45%, var(--color-line));
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-warn) 12%, transparent);
  color: var(--color-warn);
  font-size: 11px;
  font-weight: 600;
}

.dm-messages {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 20px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.dm-empty {
  margin: auto;
  color: var(--color-muted);
  font-size: 13px;
}

.dm-empty.error {
  color: var(--color-danger);
}

.dm-date-divider {
  position: sticky;
  top: 6px;
  z-index: 2;
  display: flex;
  justify-content: center;
  padding: 4px 0;
  pointer-events: none;
}

.dm-date-divider span {
  padding: 3px 12px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-panel) 92%, transparent);
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 11px;
  box-shadow: var(--shadow-card);
}

.dm-bubble-row {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  width: 100%;
  max-width: 100%;
}

.dm-bubble-row.outgoing {
  justify-content: flex-end;
}

.dm-peer-avatar {
  width: 30px;
  height: 30px;
  border-radius: 50%;
  object-fit: cover;
  flex-shrink: 0;
}

.dm-bubble-wrap {
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-width: var(--bubble-max-w-pct, 82%);
  min-width: 0;
}

.dm-bubble-row.outgoing .dm-bubble-wrap {
  align-items: flex-end;
}

.dm-bubble {
  padding: var(--bubble-pad-y, 8px) var(--bubble-pad-x, 13px);
  border-radius: var(--bubble-radius, 14px);
  box-shadow: var(--bubble-shadow);
  font-size: var(--bubble-font-size, 13.5px);
  line-height: var(--bubble-line-height, 1.68);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  transition:
    background 140ms ease,
    border-color 140ms ease,
    border-radius 140ms ease,
    box-shadow 140ms ease,
    color 140ms ease;
}

.dm-bubble.in {
  background: var(--bubble-in-bg);
  color: var(--bubble-in-text, var(--color-ink));
  border: 1px solid var(--bubble-in-border);
  border-bottom-left-radius: var(--bubble-corner-radius, 4px);
}

.dm-bubble.out {
  background: var(--bubble-out-bg);
  color: var(--bubble-out-text, var(--color-ink));
  border: 1px solid var(--bubble-out-border);
  border-bottom-right-radius: var(--bubble-corner-radius, 4px);
}

.dm-bubble.in a,
.dm-bubble.in :deep(a) {
  color: var(--bubble-in-link, var(--color-accent));
  text-decoration: underline;
  text-underline-offset: 2px;
}

.dm-bubble.out a,
.dm-bubble.out :deep(a) {
  color: var(--bubble-out-link, var(--color-accent));
  text-decoration: underline;
  text-underline-offset: 2px;
}

.dm-bubble-body {
  display: flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
}

.dm-bubble-row.outgoing .dm-bubble-body {
  flex-direction: row-reverse;
}

.dm-bubble-more {
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 13px;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  opacity: 0;
  transition: opacity 120ms ease;
}

.dm-bubble-row:hover .dm-bubble-more,
.dm-bubble-row:focus-within .dm-bubble-more {
  opacity: 1;
}

.dm-bubble-more:hover {
  color: var(--color-ink);
  border-color: var(--color-accent);
}

.dm-bubble.recalled {
  opacity: 0.62;
}

.dm-recalled-badge {
  margin-top: 4px;
  font-size: 11px;
  font-weight: 500;
  color: var(--color-danger);
}

.dm-msg-time {
  font-family: var(--font-family-mono);
  font-size: 10px;
  color: var(--color-muted);
  padding: 0 4px;
}

.dm-composer {
  position: relative;
  padding: 10px 18px 14px;
  border-top: 1px solid var(--color-line);
  background: var(--color-wash);
  display: grid;
  gap: 8px;
}

.dm-composer.is-dragging-file {
  box-shadow: inset 0 0 0 2px var(--color-accent);
}

.dm-drop-overlay {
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

.dm-preview {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 8px;
  border: 1px solid var(--color-line);
  border-radius: 9px;
  background: var(--color-panel);
  width: fit-content;
  max-width: 100%;
}

.dm-file-badge {
  flex: 0 0 auto;
  padding: 3px 7px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--color-accent) 14%, transparent);
  color: var(--color-accent);
  font-family: var(--font-family-mono);
  font-size: 11px;
  font-weight: 700;
}

.dm-file-meta {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}

.dm-file-name {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--color-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 240px;
}

.dm-file-size {
  font-size: 11px;
  color: var(--color-muted);
}

.dm-preview img {
  max-width: 120px;
  max-height: 120px;
  border-radius: 6px;
}

.dm-preview-remove {
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 50%;
  background: var(--color-surface-subtle);
  color: var(--color-muted);
  cursor: pointer;
}

.dm-send-error {
  color: var(--color-danger);
  font-size: 12px;
}

.dm-composer-card {
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-panel);
  padding: 8px 10px;
  box-shadow: var(--shadow-card);
  transition:
    border-color 140ms ease,
    box-shadow 140ms ease;
}

.dm-composer-card:focus-within {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px var(--color-accent-soft);
}

.dm-composer-card textarea {
  width: 100%;
  min-height: 46px;
  resize: vertical;
  border: 0;
  background: transparent;
  color: var(--color-ink);
  outline: none;
  font-size: 13.5px;
  line-height: 1.55;
}

.dm-composer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 6px;
  border-top: 1px solid color-mix(in srgb, var(--color-line) 65%, transparent);
}

.dm-composer-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.hidden-file {
  display: none;
}

.dm-tool-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-muted);
  cursor: pointer;
}

.dm-tool-btn:hover:not(:disabled) {
  color: var(--color-ink);
  border-color: var(--color-accent);
}

.dm-hint {
  color: var(--color-muted);
  font-size: 11.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dm-send-btn {
  padding: 6px 16px;
  border: 0;
  border-radius: 8px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}

.dm-send-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.dm-offline-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 18px;
  border-top: 1px solid color-mix(in srgb, var(--color-warn) 35%, var(--color-line));
  background: color-mix(in srgb, var(--color-warn) 10%, var(--color-panel));
  color: var(--color-warn);
  font-size: 12px;
}

.dm-rescan-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  padding: 5px 11px;
  border: 1px solid var(--color-accent);
  border-radius: 7px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background 140ms ease;
}

.dm-rescan-btn:hover {
  background: var(--color-accent-h, var(--color-accent));
  border-color: var(--color-accent-h, var(--color-accent));
}
</style>

<style>
/* Root-attribute-driven DM bubble overrides (unscoped so :root[...] selectors compile intact) */
:root[data-bubble-preset='glass'] .dm-bubble {
  backdrop-filter: blur(8px);
}

:root[data-bubble-align='left'] .dm-bubble-row.outgoing {
  justify-content: flex-start;
  padding-left: 38px;
}

:root[data-bubble-align='left'] .dm-bubble-row.outgoing .dm-bubble-wrap {
  align-items: flex-start;
}

:root[data-bubble-align='left'] .dm-bubble-row.outgoing .dm-bubble-body {
  flex-direction: row;
}

:root[data-bubble-align='left'] .dm-bubble.out {
  border-bottom-right-radius: var(--bubble-radius, 14px);
  border-bottom-left-radius: var(--bubble-corner-radius, 4px);
}
</style>
