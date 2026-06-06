<script setup lang="ts">
import { formatTime } from '../utils/format';
import type { Message } from '../types';

defineProps<{ message: Message }>();
</script>

<template>
  <article class="system-message">
    <div class="system-notice">
      <span class="system-label">系统提示</span>
      <span class="message-time">{{ formatTime(message.messageTime) }}</span>
      <div class="system-content">{{ message.content ?? '[系统提示]' }}</div>
    </div>
  </article>
</template>

<style scoped>
.system-message {
  display: block;
  padding: 10px 0;
  text-align: center;
}

.system-notice {
  display: inline-grid;
  grid-template-columns: auto auto;
  gap: 4px 8px;
  max-width: min(680px, 92%);
  padding: 6px 14px;
  border: 1px solid #d0d8cc;
  border-radius: 999px;
  background: #eef2ea;
  color: #566052;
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
