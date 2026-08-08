<script setup lang="ts">
import { formatTime } from '../utils/format';
import type { Message } from '../types';
import AssetRenderer from './AssetRenderer.vue';

defineProps<{ message: Message; highlighted?: boolean }>();
const emit = defineEmits<{
  (e: 'context-menu', event: MouseEvent, message: Message): void;
}>();
</script>

<template>
  <article
    :id="`message-${message.messageId}`"
    class="system-message"
    :class="{ 'message-highlight': highlighted }"
    @contextmenu.prevent="emit('context-menu', $event, message)"
  >
    <div class="system-notice">
      <div class="system-line">
        <span class="system-label">{{ $t('viewer.systemNotice') }}</span>
        <span class="message-time">{{ formatTime(message.messageTime) }}</span>
        <span class="system-content">{{ message.content ?? $t('viewer.systemFallback') }}</span>
      </div>
      <AssetRenderer :message="message" :assets="message.assets ?? []" />
    </div>
  </article>
</template>

<style scoped>
.system-message {
  display: block;
  padding: 10px 0;
  text-align: center;
}

.message-highlight {
  background: linear-gradient(90deg, color-mix(in srgb, var(--color-accent) 11%, transparent), transparent);
  border-radius: 6px;
  margin: 0 -10px;
  padding-left: 10px;
  padding-right: 10px;
}

.system-notice {
  display: inline-block;
  max-width: min(680px, 92%);
  padding: 4px 10px;
  border: 1px solid color-mix(in srgb, var(--color-line) 70%, transparent);
  border-radius: 999px;
  background: var(--color-wash);
  color: var(--color-muted);
  text-align: left;
}

.system-line {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.system-label {
  font-family: var(--font-family-mono);
  font-weight: 600;
  font-size: 10px;
  letter-spacing: 0.08em;
  opacity: 0.7;
}

.message-time {
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10px;
}

.system-content {
  min-width: 0;
  overflow: hidden;
  flex: 1 1 auto;
  white-space: nowrap;
  text-overflow: ellipsis;
  line-height: 1.3;
  font-size: 11.5px;
}
</style>
