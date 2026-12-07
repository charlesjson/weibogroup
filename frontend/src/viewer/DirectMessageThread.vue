<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import AssetRenderer from './AssetRenderer.vue';
import WeiboContentSegments from './WeiboContentSegments.vue';
import { sendDirectMessage, sendDirectMessageImage } from '../api/messages';
import { localizedError } from '../utils/api';
import { fallbackAvatar, formatDay, formatTime, localDayKey } from '../utils/format';
import { proxiedAvatarUrl } from '../utils/assets';
import { highlightWeiboSegments, type HighlightedWeiboSegment } from '../utils/search-highlights';
import type { DirectMessageContact, DirectMessageItem, Message } from '../types';

const MAX_IMAGE_BYTES: number = 25 * 1024 * 1024;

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
}>();

const emit = defineEmits<{
  (e: 'load-more', backfill: boolean): void;
  (e: 'search', query: string): void;
  (e: 'sent'): void;
  (e: 'rescan'): void;
}>();

const { locale, t } = useI18n({ useScope: 'global' });

const listRef = ref<HTMLElement | null>(null);
const filterInput = ref<string>(props.searchQuery);
const draft = ref<string>('');
const sending = ref<boolean>(false);
const sendError = ref<string>('');
const fileInputRef = ref<HTMLInputElement | null>(null);
const pendingImage = ref<{ file: Blob; name: string; previewUrl: string } | null>(null);

watch(
  () => props.searchQuery,
  (q) => {
    filterInput.value = q;
  },
);

watch(
  () => [props.accountId, props.contact.uid],
  () => {
    clearPendingImage();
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

function clearPendingImage(): void {
  if (pendingImage.value) {
    URL.revokeObjectURL(pendingImage.value.previewUrl);
    pendingImage.value = null;
  }
}

onUnmounted(clearPendingImage);

function attachImageBlob(file: Blob, name: string): void {
  if (file.size > MAX_IMAGE_BYTES) {
    sendError.value = t('viewer.imageTooLarge', { max: 25 });
    return;
  }
  clearPendingImage();
  pendingImage.value = {
    file,
    name: name || 'image.png',
    previewUrl: URL.createObjectURL(file),
  };
  sendError.value = '';
}

function onFileChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (!file.type.startsWith('image/')) {
    sendError.value = t('viewer.imageTypeInvalid');
    return;
  }
  attachImageBlob(file, file.name);
}

function onPaste(event: ClipboardEvent): void {
  const items = event.clipboardData?.items;
  if (!items) return;
  for (const item of Array.from(items)) {
    if (item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) {
        event.preventDefault();
        attachImageBlob(file, file.name || `paste-${Date.now()}.png`);
        return;
      }
    }
  }
}

async function submit(): Promise<void> {
  if (sending.value) return;
  const text = draft.value.trim();
  const image = pendingImage.value;
  if (!text && !image) return;
  sending.value = true;
  sendError.value = '';
  const targetAccount = props.accountId;
  const targetUid = props.contact.uid;
  try {
    if (text) {
      await sendDirectMessage(targetAccount, targetUid, text);
      if (props.accountId === targetAccount && props.contact.uid === targetUid) {
        draft.value = '';
      }
    }
    if (image && props.accountId === targetAccount && props.contact.uid === targetUid) {
      await sendDirectMessageImage(targetAccount, targetUid, image.file, image.name);
      if (pendingImage.value === image) clearPendingImage();
    }
    emit('sent');
    await nextTick();
    scrollToBottom();
  } catch (err: unknown) {
    sendError.value = t('viewer.dmFailed', { error: localizedError(err) });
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
      <span v-if="contact.isUnfollowed" class="dm-unfollowed-pill">
        {{ $t('viewer.dmUnfollowedPeer') }}
      </span>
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
        <div class="dm-bubble-row" :class="{ outgoing: row.outgoing }">
          <img v-if="!row.outgoing" class="dm-peer-avatar" :src="row.avatarSrc" :alt="contact.screenName" />
          <div class="dm-bubble-wrap">
            <div class="dm-bubble" :class="row.outgoing ? 'out' : 'in'">
              <div v-if="row.segments.length" class="dm-text">
                <WeiboContentSegments :segments="row.segments" :account-id="accountId" />
              </div>
              <AssetRenderer
                v-if="row.assetMessage && row.msg.assets?.length"
                :message="row.assetMessage"
                :assets="row.msg.assets"
              />
            </div>
            <div class="dm-msg-time">{{ formatTime(row.msg.messageTime) }}</div>
          </div>
        </div>
      </template>
    </div>

    <div v-if="accountOnline === false" class="dm-offline-banner" role="alert">
      <span>{{ $t('viewer.accountOfflineWarning') }}</span>
      <button type="button" class="dm-rescan-btn" @click="emit('rescan')">
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="3" width="7" height="7" rx="1" />
          <rect x="14" y="3" width="7" height="7" rx="1" />
          <rect x="3" y="14" width="7" height="7" rx="1" />
          <path d="M14 14h3v3h-3zM20 14v7M14 20h3M20 14h1" />
        </svg>
        <span>{{ $t('viewer.rescanAccount') }}</span>
      </button>
    </div>

    <form class="dm-composer" @submit.prevent="submit">
      <div v-if="pendingImage" class="dm-preview">
        <img :src="pendingImage.previewUrl" :alt="pendingImage.name" />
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
      <div v-if="sendError" class="dm-send-error">{{ sendError }}</div>
      <div class="dm-composer-card">
        <textarea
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
              @change="onFileChange"
            />
            <button
              type="button"
              class="dm-tool-btn"
              :disabled="sending"
              :title="$t('viewer.attachImage')"
              @click="fileInputRef?.click()"
            >
              📎
            </button>
            <span class="dm-hint">{{ $t('viewer.dmTargetBadge', { name: contact.screenName }) }}</span>
          </div>
          <button type="submit" class="dm-send-btn" :disabled="sending || (!draft.trim() && !pendingImage)">
            {{ sending ? $t('viewer.dmSending') : $t('viewer.send') }}
          </button>
        </div>
      </div>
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
  max-width: min(72ch, 78%);
  min-width: 0;
}

.dm-bubble-row.outgoing .dm-bubble-wrap {
  align-items: flex-end;
}

.dm-bubble {
  padding: 9px 13px;
  border-radius: 14px;
  font-size: 13.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.dm-bubble.in {
  background: var(--bubble-in-bg);
  color: var(--color-ink);
  border-bottom-left-radius: 4px;
}

.dm-bubble.out {
  background: var(--bubble-out-bg);
  color: var(--color-ink);
  border: 1px solid var(--bubble-out-border);
  border-bottom-right-radius: 4px;
}

.dm-msg-time {
  font-family: var(--font-family-mono);
  font-size: 10px;
  color: var(--color-muted);
  padding: 0 4px;
}

.dm-composer {
  padding: 10px 18px 14px;
  border-top: 1px solid var(--color-line);
  background: var(--color-wash);
  display: grid;
  gap: 8px;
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
  width: 28px;
  height: 28px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-muted);
  cursor: pointer;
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
