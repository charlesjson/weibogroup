<script setup lang="ts">
import { ref, watch, onMounted, onUnmounted } from 'vue';
import MessageItem from './MessageItem.vue';
import SystemMessage from './SystemMessage.vue';
import { formatDay, localDayKey } from '../utils/format';
import type { Message } from '../types';

const props = defineProps<{
  messages: Message[];
  focusMessageId: string | null;
  historyHint: string;
  loading?: boolean;
  browsingContext?: boolean;
  selectionMode?: boolean;
  selectedMessageIds?: Set<string>;
  firstUnreadId?: string | null;
  summaryBusy?: boolean;
  selfUid?: string | null;
}>();

const emit = defineEmits<{
  (e: 'read-visible', last: Message, includesUnread: boolean, interacted: boolean): void;
  (e: 'jump-unread'): void;
  (e: 'summarize-unread'): void;
  (e: 'return-to-latest'): void;
  (e: 'load-older'): void;
  (e: 'load-newer'): void;
  (e: 'anchor-click', message: Message): void;
  (e: 'context-menu', event: MouseEvent, message: Message): void;
  (e: 'quick-react', message: Message, attitude: string, cancel: boolean): void;
  (e: 'reply', message: Message): void;
  (e: 'open-dm', message: Message): void;
  (e: 'focus-consumed'): void;
  (e: 'toggle-selection', message: Message): void;
}>();

const containerRef = ref<HTMLElement | null>(null);
const showScrollToBottom = ref<boolean>(false);
const showScrollToTop = ref<boolean>(false);
let prependAnchor: { element: HTMLElement; bottom: number } | undefined;
let pendingFocusId: string | null = null;
let forceBottom: boolean = false;
let wasNearBottom: boolean = false;
let lastTopLoadAt: number = 0;
let lastBottomLoadAt: number = 0;
let lastBottomMessage: Message | undefined;

function isNearBottom(): boolean {
  const el: HTMLElement | null = containerRef.value;
  if (!el) return false;
  return el.scrollTop + el.clientHeight >= el.scrollHeight - 80;
}

function maybeLoadNewer(el: HTMLElement): void {
  const tail: Message | undefined = props.messages.at(-1);
  const threshold: number = props.browsingContext ? Math.max(80, el.clientHeight) : 80;
  if (!tail || el.scrollHeight - el.clientHeight - el.scrollTop > threshold) return;
  const now: number = Date.now();
  if (tail === lastBottomMessage && now - lastBottomLoadAt < 800) return;
  lastBottomMessage = tail;
  lastBottomLoadAt = now;
  emit('load-newer');
}

function isSystemMessage(msg: Message): boolean {
  return msg.messageKind === 'system_notice' || Number(msg.isSystem) === 1;
}

function dateDividerFor(index: number): string {
  const current: Message = props.messages[index];
  if (!current?.messageTime) return '';
  const currentKey: string = localDayKey(current.messageTime);
  if (!currentKey) return '';
  if (index === 0) return formatDay(current.messageTime);
  const previous: Message = props.messages[index - 1];
  const prevKey: string = localDayKey(previous?.messageTime);
  return currentKey !== prevKey ? formatDay(current.messageTime) : '';
}

function isGroupedMessage(index: number): boolean {
  if (index <= 0 || props.selectionMode) return false;
  const curr: Message = props.messages[index];
  const prev: Message = props.messages[index - 1];
  if (!curr || !prev || curr.delivery || prev.delivery) return false;
  if (isSystemMessage(curr) || isSystemMessage(prev) || curr.isRecalled || prev.isRecalled) return false;
  if (dateDividerFor(index)) return false;
  if (!curr.senderUid || curr.senderUid !== prev.senderUid) return false;
  if (!curr.messageTime || !prev.messageTime) return false;
  const diff = curr.messageTime - prev.messageTime;
  return diff >= 0 && diff <= 180;
}

function onMessageClick(event: MouseEvent, message: Message): void {
  if (!props.selectionMode || message.delivery) return;
  const target = event.target as HTMLElement;
  if (target.closest('.message-select-checkbox') || target.closest('.date-divider')) return;
  event.preventDefault();
  event.stopPropagation();
  emit('toggle-selection', message);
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
  [() => props.messages, () => props.browsingContext],
  ([messages, context], [previous, wasContext]) => {
    // A context window can end many pages before the live tail.
    wasNearBottom = !context && !wasContext && isNearBottom();
    prependAnchor = undefined;
    const first: Message = previous[0];
    if (first && messages.length > previous.length && messages[0].messageId !== first.messageId) {
      // Measure bottom at render time: prepending may collapse first's header
      // when it groups with the new predecessor, which shrinks its top edge.
      const selector: string = `#message-${CSS.escape(first.messageId)}`;
      const element = containerRef.value?.querySelector<HTMLElement>(selector);
      if (element) prependAnchor = { element, bottom: element.getBoundingClientRect().bottom };
    }
  },
  { flush: 'pre' },
);

// Apply scroll AFTER DOM update
watch(
  () => props.messages,
  (newMsgs, oldMsgs) => {
    const el: HTMLElement | null = containerRef.value;
    if (!el) return;
    const isGrowing: boolean = newMsgs.length > (oldMsgs?.length ?? 0);

    if (pendingFocusId && newMsgs.length > 0) {
      const focusId: string = pendingFocusId;
      pendingFocusId = null;
      emit('focus-consumed');
      requestAnimationFrame(() => {
        const target = el.querySelector<HTMLElement>(`#message-${CSS.escape(focusId)}`);
        if (target) {
          target.scrollIntoView({ block: 'center', behavior: 'smooth' });
          target.classList.add('message-highlight');
          setTimeout(() => target.classList.remove('message-highlight'), 3000);
        }
      });
    } else if (!forceBottom && prependAnchor && el.contains(prependAnchor.element)) {
      el.scrollTop += prependAnchor.element.getBoundingClientRect().bottom - prependAnchor.bottom;
    } else if (forceBottom || (wasNearBottom && isGrowing)) {
      forceBottom = false;
      el.scrollTop = el.scrollHeight;
    }
    prependAnchor = undefined;
  },
  { flush: 'post' },
);

function scrollToBottom(): void {
  const el: HTMLElement | null = containerRef.value;
  if (!el) return;
  el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
}

function scrollToTop(): void {
  const el: HTMLElement | null = containerRef.value;
  if (!el) return;
  el.scrollTop = 0;
  emit('load-older');
}

let frame: number = 0;
let interacted: boolean = false;
function observeVisible(): void {
  if (!frame) frame = requestAnimationFrame(reportVisible);
}
function reportVisible(): void {
  frame = 0;
  const el: HTMLElement | null = containerRef.value;
  if (!el || props.loading || document.hidden || !document.hasFocus() || !el.clientHeight) return;
  const { top, bottom }: DOMRect = el.getBoundingClientRect();
  const rows = el.querySelectorAll<HTMLElement>('.message-row');
  // Locate the last row reached by the viewport without measuring the whole archive.
  let low: number = 0,
    high: number = rows.length;
  while (low < high) {
    const mid: number = Math.floor((low + high) / 2);
    if (rows[mid].getBoundingClientRect().top < bottom - 1) low = mid + 1;
    else high = mid;
  }
  let last: Message | undefined;
  let includesUnread: boolean = false;
  for (let i: number = low - 1; i >= 0; i--) {
    const rect: DOMRect = rows[i].getBoundingClientRect();
    if (rect.bottom <= top) break;
    const msg: Message = props.messages[i];
    if (!msg || msg.delivery) continue;
    if (!last && (rect.bottom <= bottom + 1 || rect.top <= top + 1)) last = msg;
    if (msg.messageId === props.firstUnreadId) includesUnread = true;
  }
  if (last) emit('read-visible', last, includesUnread, interacted);
  interacted = false;
}

function jumpToUnread(): void {
  cancelAnimationFrame(frame);
  reportVisible();
  emit('jump-unread');
}
function userScroll(): void {
  interacted = true;
  observeVisible();
}
function revealUnread(id: string): boolean {
  const target = containerRef.value?.querySelector<HTMLElement>(`#message-${CSS.escape(id)}`);
  if (!target) return false;
  target.scrollIntoView({ block: 'start', behavior: 'instant' });
  target.classList.add('message-highlight');
  setTimeout(() => target.classList.remove('message-highlight'), 2200);
  observeVisible();
  return true;
}
let resize: ResizeObserver | undefined;
onMounted(() => {
  document.addEventListener('visibilitychange', observeVisible);
  window.addEventListener('focus', observeVisible);
  resize = new ResizeObserver(observeVisible);
  if (containerRef.value) resize.observe(containerRef.value);
});
onUnmounted(() => {
  resize?.disconnect();
  cancelAnimationFrame(frame);
  document.removeEventListener('visibilitychange', observeVisible);
  window.removeEventListener('focus', observeVisible);
});
watch([() => props.messages, () => props.loading], observeVisible, { flush: 'post' });

function onScroll(): void {
  observeVisible();
  const el: HTMLElement | null = containerRef.value;
  if (!el) return;
  showScrollToBottom.value = !isNearBottom();
  showScrollToTop.value = el.scrollTop > 80;
  if (el.scrollTop <= 0) {
    const now: number = Date.now();
    if (now - lastTopLoadAt >= 800) {
      lastTopLoadAt = now;
      emit('load-older');
    }
  }
  maybeLoadNewer(el);
}

function onWheel(event: WheelEvent): void {
  userScroll();
  const el: HTMLElement | null = containerRef.value;
  if (!el) return;
  if (event.deltaY < 0 && el.scrollTop <= 0) {
    const now: number = Date.now();
    if (now - lastTopLoadAt >= 800) {
      lastTopLoadAt = now;
      emit('load-older');
    }
  }
  if (event.deltaY > 0) maybeLoadNewer(el);
}

function stickToBottom(): void {
  forceBottom = true;
}

defineExpose({ stickToBottom, revealUnread });
</script>

<template>
  <div class="messages-wrapper">
    <slot name="toolbar" />
    <div class="message-scroll-area">
      <div
        class="messages"
        ref="containerRef"
        @pointerdown="userScroll"
        @keydown="userScroll"
        @scroll.passive="onScroll"
        @wheel.passive="onWheel"
      >
        <div v-if="historyHint" class="history-hint">{{ historyHint }}</div>
        <div v-if="loading && !messages.length" class="empty-state">{{ $t('common.loading') }}</div>
        <div v-else-if="!messages.length && !historyHint" class="empty-state">
          {{ $t('viewer.noMatchingMessages') }}
        </div>
        <div
          v-for="(msg, index) in messages"
          :key="msg.messageId"
          class="message-row"
          :class="{
            selecting: selectionMode,
            selected: selectionMode && selectedMessageIds?.has(String(msg.messageId)),
          }"
          @click.capture="onMessageClick($event, msg)"
        >
          <div v-if="dateDividerFor(index)" class="date-divider">
            <span>{{ dateDividerFor(index) }}</span>
          </div>
          <input
            v-if="selectionMode"
            class="message-select-checkbox"
            type="checkbox"
            :aria-label="$t('viewer.selectMessageLabel', { id: msg.messageId })"
            :checked="selectedMessageIds?.has(String(msg.messageId)) ?? false"
            :disabled="!!msg.delivery"
            @change="emit('toggle-selection', msg)"
          />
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
            :grouped="isGroupedMessage(index)"
            :is-self="Boolean(selfUid && msg.senderUid && String(msg.senderUid) === String(selfUid))"
            @anchor-click="emit('anchor-click', $event)"
            @context-menu="(event, message) => emit('context-menu', event, message)"
            @quick-react="(message, attitude, cancel) => emit('quick-react', message, attitude, cancel)"
            @reply="emit('reply', $event)"
            @open-dm="emit('open-dm', $event)"
          />
        </div>
      </div>
      <div v-if="firstUnreadId || browsingContext" class="floating-actions">
        <button
          v-if="browsingContext"
          type="button"
          class="context-return-btn"
          @click="emit('return-to-latest')"
        >
          {{ $t('viewer.backToLatest') }}
        </button>
        <div v-if="firstUnreadId" class="unread-actions">
          <button type="button" @click="jumpToUnread">{{ $t('viewer.firstUnread') }}</button>
          <button type="button" :disabled="summaryBusy" @click="emit('summarize-unread')">
            {{ $t('viewer.summarizeUnread') }}
          </button>
        </div>
      </div>
      <Transition name="scroll-btn">
        <button
          v-if="showScrollToTop"
          class="scroll-to-top"
          @click="scrollToTop"
          :title="$t('viewer.scrollOldest')"
        >
          ↑
        </button>
      </Transition>
      <Transition name="scroll-btn">
        <button
          v-if="showScrollToBottom"
          class="scroll-to-bottom"
          @click="scrollToBottom"
          :title="$t('viewer.scrollLatest')"
        >
          ↓
        </button>
      </Transition>
    </div>
  </div>
</template>

<style scoped>
.floating-actions {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  position: absolute;
  right: 14px;
  bottom: 60px;
  z-index: 4;
}

.unread-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
}

.unread-actions button,
.context-return-btn {
  padding: 6px 11px;
  border-radius: 14px;
  border: 1px solid var(--color-line);
  background: var(--color-surface);
  color: var(--color-accent);
  font-size: 12px;
  box-shadow: var(--shadow-card);
  cursor: pointer;
  transition:
    background 140ms ease,
    border-color 140ms ease;
}

.unread-actions button:hover:not(:disabled),
.context-return-btn:hover {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
}

.context-return-btn {
  background: var(--color-ink);
  border-color: var(--color-ink);
  color: var(--color-panel);
}

.context-return-btn:hover {
  background: var(--color-accent);
  border-color: var(--color-accent);
  color: #fff;
}

.date-divider {
  position: sticky;
  top: 8px;
  z-index: 3;
  display: flex;
  justify-content: center;
  padding: 10px 0 4px;
  pointer-events: none;
  user-select: none;
}

.date-divider span {
  padding: 3px 12px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-panel) 92%, transparent);
  backdrop-filter: blur(6px);
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 11px;
  font-weight: 500;
  box-shadow: var(--shadow-card);
}

.message-row.selecting .date-divider {
  grid-column: 1 / -1;
}

.messages-wrapper {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.messages {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 20px;
}

.message-scroll-area {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}

.message-row.selecting {
  display: grid;
  grid-template-columns: 24px minmax(0, 1fr);
  gap: 8px;
  cursor: pointer;
}

.message-row.selected {
  background: var(--color-accent-soft);
  border-radius: 6px;
}

.message-row:last-child :deep(.message) {
  border-bottom: none;
}

.message-select-checkbox {
  width: 16px;
  height: 16px;
  margin: 17px 0 0;
  accent-color: var(--color-accent);
  cursor: pointer;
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
  transition:
    background 140ms ease,
    color 140ms ease;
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
  transition:
    opacity 180ms ease,
    transform 180ms ease;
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
