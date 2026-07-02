<script setup lang="ts">
import { computed } from 'vue';
import { formatTime, fallbackAvatar } from '../utils/format';
import { buildMessageUrl } from '../composables/useUrlState';
import { proxiedAvatarUrl } from '../utils/assets';
import AssetRenderer from './AssetRenderer.vue';
import type { Message } from '../types';

const props = defineProps<{ message: Message; highlighted: boolean }>();
const emit = defineEmits<{ (e: 'anchor-click', message: Message): void }>();

const showRecalled = computed(() => Boolean(props.message.isRecalled));

function onAnchorClick(event: MouseEvent): void {
  event.preventDefault();
  emit('anchor-click', props.message);
}

interface ContentSegment {
  text: string;
  href?: string;
}

const URL_RE = /https?:\/\/[^\s"'<>）)]+/g;

const contentSegments = computed<ContentSegment[]>(() => {
  const raw = props.message.content;
  if (!raw) return [];
  const segments: ContentSegment[] = [];
  let lastIndex = 0;
  for (const match of raw.matchAll(URL_RE)) {
    if (match.index! > lastIndex) {
      segments.push({ text: raw.slice(lastIndex, match.index!) });
    }
    segments.push({ text: match[0], href: match[0] });
    lastIndex = match.index! + match[0].length;
  }
  if (lastIndex < raw.length) {
    segments.push({ text: raw.slice(lastIndex) });
  }
  return segments;
});
</script>

<template>
  <article :id="`message-${message.messageId}`" class="message" :class="{ 'message-highlight': highlighted }">
    <img
      class="avatar"
      loading="lazy"
      :src="proxiedAvatarUrl(message.accountId, message.senderAvatarUrl) || fallbackAvatar(message.senderName ?? message.senderUid)"
      :alt="message.senderName ?? message.senderUid ?? $t('viewer.sender')"
    />
    <div>
      <div class="message-head">
        <span class="sender">{{ message.senderName ?? message.senderUid ?? $t('common.unknownSender') }}</span>
        <span class="message-time">{{ formatTime(message.messageTime) }}</span>
        <span class="muted">{{ message.groupName ?? '' }}</span>
        <a
          class="message-anchor"
          :href="buildMessageUrl(message.accountId, message.groupId, message.messageId)"
          :title="$t('viewer.messageLink')"
          @click="onAnchorClick"
        >#</a>
      </div>
      <div class="message-content">
        <template v-if="contentSegments.length">
          <template v-for="(seg, i) in contentSegments" :key="i">
            <a v-if="seg.href" :href="seg.href" target="_blank" rel="noreferrer noopener">{{ seg.text }}</a>
            <template v-else>{{ seg.text }}</template>
          </template>
        </template>
        <template v-else>{{ `[media_type=${message.mediaType ?? 'unknown'}]` }}</template>
      </div>
      <AssetRenderer :message="message" :assets="message.assets ?? []" />
      <div v-if="showRecalled" class="message-status">{{ $t('viewer.recalled') }}</div>
    </div>
  </article>
</template>

<style scoped>
.message {
  display: grid;
  grid-template-columns: 36px minmax(0, 1fr);
  gap: 12px;
  padding: 13px 0;
  border-bottom: 1px solid rgb(221 228 220 / 55%);
}

.message:last-child {
  border-bottom: none;
}

.message-highlight {
  background: linear-gradient(90deg, rgb(220 239 232 / 65%), transparent);
  border-radius: 6px;
  margin: 0 -10px;
  padding-left: 10px;
  padding-right: 10px;
}

.avatar {
  width: 34px;
  height: 34px;
  border: 1.5px solid var(--color-line);
  border-radius: 50%;
  background: var(--color-accent-soft);
  object-fit: cover;
  flex-shrink: 0;
}

.message-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
}

.sender {
  font-weight: 600;
  font-size: 13px;
}

.message-time,
.muted {
  color: var(--color-muted);
  font-size: 12px;
}

.message-anchor {
  color: var(--color-accent);
  text-decoration: none;
  font-size: 12px;
  font-weight: 500;
  opacity: 0;
  transition: opacity 140ms ease;
  margin-left: 1px;
}

.message:hover .message-anchor {
  opacity: 1;
}

.message-anchor:hover {
  text-decoration: underline;
}

.message-content {
  margin-top: 4px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.6;
}

.message-content a {
  color: var(--color-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.message-content a:hover {
  color: var(--color-accent);
}

.message-status {
  margin-top: 6px;
  color: var(--color-danger);
  font-size: 11px;
  font-weight: 500;
  text-align: right;
}

.message-status {
  margin-top: 6px;
  color: #8d4a28;
  font-size: 11px;
  font-weight: 500;
  text-align: right;
}
</style>
