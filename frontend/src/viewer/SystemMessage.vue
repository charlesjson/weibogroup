<script setup lang="ts">
import { formatTime } from '../utils/format';
import type { Message } from '../types';

defineProps<{ message: Message; highlighted?: boolean }>();
</script>

<template>
  <article :id="`message-${message.messageId}`" class="system-message" :class="{ 'message-highlight': highlighted }">
    <div class="system-notice">
      <span class="system-label">{{ $t('viewer.systemNotice') }}</span>
      <span class="message-time">{{ formatTime(message.messageTime) }}</span>
      <div class="system-content">{{ message.content ?? $t('viewer.systemFallback') }}</div>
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
  background: linear-gradient(90deg, rgb(220 239 232 / 65%), transparent);
  border-radius: 6px;
  margin: 0 -10px;
  padding-left: 10px;
  padding-right: 10px;
}

.system-notice {
  display: inline-grid;
  grid-template-columns: auto auto;
  gap: 4px 8px;
  max-width: min(680px, 92%);
  padding: 6px 14px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-wash);
  color: var(--color-muted);
  text-align: left;
}

.system-label {
  font-weight: 600;
  font-size: 11px;
  opacity: 0.65;
}

.message-time {
  color: var(--color-muted);
  font-size: 12px;
}

.system-content {
  grid-column: 1 / -1;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.45;
  font-size: 13px;
}
</style>
