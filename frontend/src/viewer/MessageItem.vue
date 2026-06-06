<script setup lang="ts">
import { formatTime, fallbackAvatar } from '../utils/format';
import { buildMessageUrl } from '../composables/useUrlState';
import { proxiedAvatarUrl } from '../utils/assets';
import AssetRenderer from './AssetRenderer.vue';
import type { Message } from '../types';

const props = defineProps<{ message: Message; highlighted: boolean }>();
const emit = defineEmits<{ (e: 'anchor-click', message: Message): void }>();

function onAnchorClick(event: MouseEvent): void {
  event.preventDefault();
  emit('anchor-click', props.message);
}
</script>

<template>
  <article :id="`message-${message.messageId}`" class="message" :class="{ 'message-highlight': highlighted }">
    <img
      class="avatar"
      loading="lazy"
      :src="proxiedAvatarUrl(message.accountId, message.senderAvatarUrl) || fallbackAvatar(message.senderName ?? message.senderUid)"
      :alt="message.senderName ?? message.senderUid ?? '发送人'"
    />
    <div>
      <div class="message-head">
        <span class="sender">{{ message.senderName ?? message.senderUid ?? '未知发送人' }}</span>
        <span class="message-time">{{ formatTime(message.messageTime) }}</span>
        <span class="muted">{{ message.groupName ?? '' }}</span>
        <a
          class="message-anchor"
          :href="buildMessageUrl(message.accountId, message.groupId, message.messageId)"
          title="复制或打开这条消息的链接"
          @click="onAnchorClick"
        >#</a>
      </div>
      <div class="message-content">{{ message.content ?? `[media_type=${message.mediaType ?? 'unknown'}]` }}</div>
      <AssetRenderer :message="message" :assets="message.assets ?? []" />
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
</style>
