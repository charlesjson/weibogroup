<script setup lang="ts">
import { ref, watch, nextTick } from 'vue';
import MessageItem from './MessageItem.vue';
import SystemMessage from './SystemMessage.vue';
import type { Message, ScrollSnapshot } from '../types';

const props = defineProps<{
  messages: Message[];
  focusMessageId: string | null;
  historyHint: string;
}>();

const emit = defineEmits<{
  (e: 'load-older'): void;
  (e: 'load-newer'): void;
  (e: 'anchor-click', message: Message): void;
  (e: 'focus-consumed'): void;
}>();

const containerRef = ref<HTMLElement | null>(null);
let scrollSnapshot: ScrollSnapshot | null = null;
let pendingFocusId: string | null = null;
let forceBottom = false;
let wasNearBottom = false;
let lastTopLoadAt = 0;
let lastBottomLoadAt = 0;

function isNearBottom(): boolean {
  const el = containerRef.value;
  if (!el) return false;
  return el.scrollTop + el.clientHeight >= el.scrollHeight - 80;
}

function captureSnapshot(): ScrollSnapshot | null {
  const el = containerRef.value;
  if (!el || !el.childElementCount || isNearBottom()) return null;
  return { previousHeight: el.scrollHeight, previousTop: el.scrollTop };
}

function isSystemMessage(msg: Message): boolean {
  return msg.messageKind === 'system_notice' || Number(msg.isSystem) === 1;
}

watch(
  () => props.focusMessageId,
  (id) => {
    if (id) pendingFocusId = id;
  },
  { immediate: true },
);

// Capture scroll state BEFORE DOM update
watch(
  () => props.messages,
  () => {
    wasNearBottom = !scrollSnapshot && !pendingFocusId && isNearBottom();
  },
  { flush: 'pre' },
);

// Apply scroll AFTER DOM update
watch(
  () => props.messages,
  (newMsgs, oldMsgs) => {
    const el = containerRef.value;
    if (!el) return;
    const isGrowing = newMsgs.length > (oldMsgs?.length ?? 0);

    if (pendingFocusId) {
      const focusId = pendingFocusId;
      pendingFocusId = null;
      emit('focus-consumed');
      requestAnimationFrame(() => {
        const target = el.querySelector<HTMLElement>(`#message-${CSS.escape(focusId)}`);
        if (target) {
          target.scrollIntoView({ block: 'center', behavior: 'instant' });
          target.classList.add('message-highlight');
          setTimeout(() => target.classList.remove('message-highlight'), 3000);
        }
      });
    } else if (scrollSnapshot) {
      const snap = scrollSnapshot;
      scrollSnapshot = null;
      el.scrollTop = Math.max(0, el.scrollHeight - snap.previousHeight + snap.previousTop);
    } else if (forceBottom || (wasNearBottom && isGrowing)) {
      forceBottom = false;
      el.scrollTop = el.scrollHeight;
    }
  },
  { flush: 'post' },
);

function onScroll(): void {
  const el = containerRef.value;
  if (!el) return;
  if (el.scrollTop <= 0) {
    const now = Date.now();
    if (now - lastTopLoadAt >= 800) {
      lastTopLoadAt = now;
      scrollSnapshot = captureSnapshot();
      emit('load-older');
    }
  }
  if (isNearBottom()) {
    const now = Date.now();
    if (now - lastBottomLoadAt >= 800) {
      lastBottomLoadAt = now;
      emit('load-newer');
    }
  }
}

function onWheel(event: WheelEvent): void {
  const el = containerRef.value;
  if (!el) return;
  if (event.deltaY < 0 && el.scrollTop <= 0) {
    const now = Date.now();
    if (now - lastTopLoadAt >= 800) {
      lastTopLoadAt = now;
      scrollSnapshot = captureSnapshot();
      emit('load-older');
    }
  }
  if (event.deltaY > 0 && isNearBottom()) {
    const now = Date.now();
    if (now - lastBottomLoadAt >= 800) {
      lastBottomLoadAt = now;
      emit('load-newer');
    }
  }
}

function stickToBottom(): void {
  forceBottom = true;
}

defineExpose({ captureSnapshot, stickToBottom });
</script>

<template>
  <div class="messages" ref="containerRef" @scroll.passive="onScroll" @wheel.passive="onWheel">
    <div v-if="historyHint" class="history-hint">{{ historyHint }}</div>
    <div v-if="!messages.length" class="empty-state">没有匹配消息</div>
    <template v-for="msg in messages" :key="msg.messageId">
      <SystemMessage v-if="isSystemMessage(msg)" :message="msg" />
      <MessageItem
        v-else
        :message="msg"
        :highlighted="focusMessageId != null && focusMessageId === String(msg.messageId)"
        @anchor-click="emit('anchor-click', $event)"
      />
    </template>
  </div>
</template>

<style scoped>
.messages {
  height: 100%;
  overflow-y: auto;
  padding: 0 20px;
}

.history-hint {
  padding: 7px 18px;
  font-size: 12px;
  color: var(--color-accent);
  background: var(--color-accent-soft);
  border-bottom: 1px solid #c8e4da;
  margin: 0 -20px;
}

.empty-state {
  display: grid;
  min-height: 200px;
  place-items: center;
  color: var(--color-muted);
  font-size: 13px;
}
</style>
