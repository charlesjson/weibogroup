<script setup lang="ts">
import { ref, watch, nextTick } from 'vue';
import MessageItem from './MessageItem.vue';
import SystemMessage from './SystemMessage.vue';
import type { Message, ScrollSnapshot } from '../types';

const props = defineProps<{
  messages: Message[];
  focusMessageId: string | null;
  historyHint: string;
  loading?: boolean;
}>();

const emit = defineEmits<{
  (e: 'load-older'): void;
  (e: 'load-newer'): void;
  (e: 'anchor-click', message: Message): void;
  (e: 'context-menu', event: MouseEvent, message: Message): void;
  (e: 'focus-consumed'): void;
}>();

const containerRef = ref<HTMLElement | null>(null);
const showScrollToBottom = ref(false);
const showScrollToTop = ref(false);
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

    if (pendingFocusId && newMsgs.length > 0) {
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

function scrollToBottom(): void {
  const el = containerRef.value;
  if (!el) return;
  el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
}

function scrollToTop(): void {
  const el = containerRef.value;
  if (!el) return;
  scrollSnapshot = captureSnapshot();
  el.scrollTop = 0;
  emit('load-older');
}

function onScroll(): void {
  const el = containerRef.value;
  if (!el) return;
  showScrollToBottom.value = !isNearBottom();
  showScrollToTop.value = el.scrollTop > 80;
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
  <div class="messages-wrapper">
    <div class="messages" ref="containerRef" @scroll.passive="onScroll" @wheel.passive="onWheel">
      <div v-if="historyHint" class="history-hint">{{ historyHint }}</div>
      <div v-if="loading && !messages.length" class="empty-state">{{ $t('common.loading') }}</div>
      <div v-else-if="!messages.length" class="empty-state">{{ $t('viewer.noMatchingMessages') }}</div>
      <template v-for="msg in messages" :key="msg.messageId">
        <SystemMessage
          v-if="isSystemMessage(msg)"
          :message="msg"
          :highlighted="focusMessageId != null && focusMessageId === String(msg.messageId)"
          @context-menu="(event, message) => emit('context-menu', event, message)"
        />
        <MessageItem
          v-else
          :message="msg"
          :highlighted="focusMessageId != null && focusMessageId === String(msg.messageId)"
          @anchor-click="emit('anchor-click', $event)"
          @context-menu="(event, message) => emit('context-menu', event, message)"
        />
      </template>
    </div>
    <Transition name="scroll-btn">
      <button v-if="showScrollToTop" class="scroll-to-top" @click="scrollToTop" :title="$t('viewer.scrollOldest')">
        ↑
      </button>
    </Transition>
    <Transition name="scroll-btn">
      <button v-if="showScrollToBottom" class="scroll-to-bottom" @click="scrollToBottom" :title="$t('viewer.scrollLatest')">
        ↓
      </button>
    </Transition>
  </div>
</template>

<style scoped>
.messages-wrapper {
  position: relative;
  height: 100%;
  min-height: 0;
}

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
  border-bottom: 1px solid var(--color-line);
  margin: 0 -20px;
}

.empty-state {
  display: grid;
  min-height: 200px;
  place-items: center;
  color: var(--color-muted);
  font-size: 13px;
}

.scroll-to-top,
.scroll-to-bottom {
  position: absolute;
  right: 20px;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  border: 1px solid var(--color-line);
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  box-shadow: var(--shadow-card);
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background 140ms ease, color 140ms ease;
}

.scroll-to-top {
  top: 16px;
}

.scroll-to-bottom {
  bottom: 16px;
}

.scroll-to-top:hover,
.scroll-to-bottom:hover {
  background: var(--color-ink);
  border-color: var(--color-ink);
  color: var(--color-panel);
}

.scroll-btn-enter-active,
.scroll-btn-leave-active {
  transition: opacity 180ms ease, transform 180ms ease;
}

.scroll-to-bottom.scroll-btn-enter-from,
.scroll-to-bottom.scroll-btn-leave-to {
  opacity: 0;
  transform: translateY(8px);
}

.scroll-to-top.scroll-btn-enter-from,
.scroll-to-top.scroll-btn-leave-to {
  opacity: 0;
  transform: translateY(-8px);
}
</style>
