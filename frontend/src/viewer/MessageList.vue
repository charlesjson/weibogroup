<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted } from 'vue';
import { useI18n } from 'vue-i18n';
import MessageItem from './MessageItem.vue';
import SystemMessage from './SystemMessage.vue';
import { formatDay, formatTime, localDayKey } from '../utils/format';
import type { SpecialFollowUnreadMessage } from '../api/special-follows';
import type { Message } from '../types';

const props = defineProps<{
  messages: Message[];
  focusMessageId: string | null;
  historyHint: string;
  loading?: boolean;
  loadingOlder?: boolean;
  browsingContext?: boolean;
  searchActive?: boolean;
  relevanceSearch?: boolean;
  hasMoreSearch?: boolean;
  loadingMoreSearch?: boolean;
  selectionMode?: boolean;
  selectedMessageIds?: Set<string>;
  firstUnreadId?: string | null;
  summaryBusy?: boolean;
  selfUid?: string | null;
  specialFollowUnread?: SpecialFollowUnreadMessage[];
  specialFollowUnreadTotal?: number;
  specialFollowUids?: ReadonlySet<string>;
}>();

const emit = defineEmits<{
  (e: 'read-visible', last: Message, includesUnread: boolean, interacted: boolean): void;
  (e: 'jump-unread'): void;
  (e: 'jump-special-follow', messageId?: string): void;
  (e: 'summarize-unread'): void;
  (e: 'return-to-latest'): void;
  (e: 'load-older'): void;
  (e: 'load-newer'): void;
  (e: 'load-more-search'): void;
  (e: 'anchor-click', message: Message): void;
  (e: 'view-in-context', message: Message): void;
  (e: 'context-menu', event: MouseEvent, message: Message): void;
  (e: 'quick-react', message: Message, attitude: string, cancel: boolean): void;
  (e: 'reply', message: Message): void;
  (e: 'open-dm', message: Message): void;
  (e: 'focus-consumed'): void;
  (e: 'toggle-selection', message: Message): void;
}>();

const { locale } = useI18n({ useScope: 'global' });
const containerRef = ref<HTMLElement | null>(null);
const showScrollToBottom = ref<boolean>(false);
const showScrollToTop = ref<boolean>(false);
const isSearchList = computed<boolean>(() => Boolean(props.searchActive || props.relevanceSearch));
const specialFollowMenuOpen = ref<boolean>(false);
const specialFollowList = computed<SpecialFollowUnreadMessage[]>(() => props.specialFollowUnread ?? []);
const specialFollowTotal = computed<number>(() =>
  Math.max(props.specialFollowUnreadTotal ?? 0, specialFollowList.value.length),
);
watch(
  () => [specialFollowList.value.length, props.selfUid],
  () => {
    if (specialFollowList.value.length <= 1) {
      specialFollowMenuOpen.value = false;
    }
  },
);
function onJumpSpecialFollow(messageId?: string): void {
  specialFollowMenuOpen.value = false;
  emit('jump-special-follow', messageId);
}
let prependAnchor: { element: HTMLElement; bottom: number } | undefined;
let pendingFocusId: string | null = null;
let forceBottom: boolean = false;
let wasNearBottom: boolean = false;
let lastTopLoadAt: number = 0;
let lastBottomLoadAt: number = 0;
let lastBottomMessage: Message | undefined;
let highlightTimer: ReturnType<typeof setTimeout> | null = null;
let highlightedEl: HTMLElement | null = null;

function flashHighlight(target: HTMLElement, durationMs = 3000): void {
  if (highlightTimer !== null) {
    clearTimeout(highlightTimer);
    highlightTimer = null;
  }
  if (highlightedEl && highlightedEl !== target) {
    highlightedEl.classList.remove('message-highlight');
  }
  target.classList.remove('message-highlight');
  // Force reflow so repeated jumps to the same message replay the focus pulse.
  void target.offsetWidth;
  target.classList.add('message-highlight');
  highlightedEl = target;
  highlightTimer = setTimeout(() => {
    target.classList.remove('message-highlight');
    if (highlightedEl === target) highlightedEl = null;
    highlightTimer = null;
  }, durationMs);
}

function isNearBottom(): boolean {
  const el: HTMLElement | null = containerRef.value;
  if (!el) return false;
  return el.scrollTop + el.clientHeight >= el.scrollHeight - 80;
}

function maybeLoadNewer(el: HTMLElement): void {
  const tail: Message | undefined = props.messages.at(-1);
  if (props.relevanceSearch) {
    if (!props.hasMoreSearch || props.loadingMoreSearch) return;
    if (el.scrollHeight - el.clientHeight - el.scrollTop > 160) return;
    const now: number = Date.now();
    if (tail === lastBottomMessage && now - lastBottomLoadAt < 800) return;
    lastBottomMessage = tail;
    lastBottomLoadAt = now;
    emit('load-more-search');
    return;
  }
  if (props.searchActive) return;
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

interface RowMetadata {
  msg: Message;
  isSystem: boolean;
  dateDivider: string;
  grouped: boolean;
  isSelf: boolean;
}

const rowItems = computed<RowMetadata[]>(() => {
  // Touch locale so day dividers recompute on language switch.
  void locale.value;
  const list: Message[] = props.messages;
  const selecting: boolean = Boolean(props.selectionMode);
  const selfUidStr: string | null = props.selfUid ? String(props.selfUid) : null;
  const rows: RowMetadata[] = new Array(list.length);
  let prevDayKey: string = '';

  for (let i: number = 0; i < list.length; i++) {
    const msg: Message = list[i];
    const system: boolean = isSystemMessage(msg);
    const dayKey: string = !props.relevanceSearch && msg.messageTime ? localDayKey(msg.messageTime) : '';
    const dateDivider: string =
      dayKey && (i === 0 || dayKey !== prevDayKey) ? formatDay(msg.messageTime) : '';
    prevDayKey = dayKey;

    let grouped: boolean = false;
    if (i > 0 && !isSearchList.value && !selecting && !system && !msg.delivery && !msg.isRecalled) {
      const prev: Message = list[i - 1];
      if (
        prev &&
        !prev.delivery &&
        !rows[i - 1].isSystem &&
        !prev.isRecalled &&
        !dateDivider &&
        msg.senderUid &&
        msg.senderUid === prev.senderUid &&
        msg.messageTime &&
        prev.messageTime
      ) {
        const diff: number = msg.messageTime - prev.messageTime;
        grouped = diff >= 0 && diff <= 180;
      }
    }

    rows[i] = {
      msg,
      isSystem: system,
      dateDivider,
      grouped,
      isSelf: Boolean(selfUidStr && msg.senderUid && String(msg.senderUid) === selfUidStr),
    };
  }
  return rows;
});

function onContextMenu(event: MouseEvent, message: Message): void {
  emit('context-menu', event, message);
}

function onQuickReact(message: Message, attitude: string, cancel: boolean): void {
  emit('quick-react', message, attitude, cancel);
}

function onAnchorClick(message: Message): void {
  emit('anchor-click', message);
}

function onReply(message: Message): void {
  emit('reply', message);
}

function onOpenDm(message: Message): void {
  emit('open-dm', message);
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
    // A context window can end many pages before the live tail; relevance
    // search renders the best match at top and paginates downward.
    wasNearBottom = !props.relevanceSearch && !context && !wasContext && isNearBottom();
    prependAnchor = undefined;
    const first: Message = previous[0];
    if (
      !props.relevanceSearch &&
      first &&
      messages.length > previous.length &&
      (messages[0].messageId !== first.messageId ||
        messages[0].groupId !== first.groupId ||
        messages[0].accountId !== first.accountId)
    ) {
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
    const prevLen: number = oldMsgs?.length ?? 0;
    const isGrowing: boolean = newMsgs.length > prevLen;

    if (pendingFocusId && newMsgs.length > 0) {
      const focusId: string = pendingFocusId;
      pendingFocusId = null;
      emit('focus-consumed');
      requestAnimationFrame(() => {
        const target = el.querySelector<HTMLElement>(`#message-${CSS.escape(focusId)}`);
        if (target) {
          target.scrollIntoView({ block: 'center', behavior: 'smooth' });
          flashHighlight(target, 3000);
        }
      });
    } else if (props.relevanceSearch) {
      forceBottom = false;
      if (prevLen === 0 && newMsgs.length > 0) {
        el.scrollTop = 0;
      }
    } else if (!forceBottom && prependAnchor && el.contains(prependAnchor.element)) {
      el.scrollTop += prependAnchor.element.getBoundingClientRect().bottom - prependAnchor.bottom;
    } else if (
      forceBottom ||
      (props.searchActive && prevLen === 0 && newMsgs.length > 0) ||
      (wasNearBottom && isGrowing)
    ) {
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
  flashHighlight(target, 2200);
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
  if (highlightTimer !== null) clearTimeout(highlightTimer);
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

function focusMessageElement(id: string): boolean {
  const target = containerRef.value?.querySelector<HTMLElement>(`#message-${CSS.escape(id)}`);
  if (!target) return false;
  target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  flashHighlight(target, 3000);
  return true;
}

defineExpose({ stickToBottom, revealUnread, focusMessageElement });
</script>

<template>
  <div class="messages-wrapper">
    <slot name="search-banner" />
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
        <div
          v-if="searchActive && !relevanceSearch && messages.length > 0 && hasMoreSearch"
          class="search-load-more-row"
        >
          <button
            type="button"
            class="search-load-more-btn"
            :disabled="loadingOlder"
            @click="emit('load-older')"
          >
            {{ loadingOlder ? $t('common.loading') : $t('viewer.searchLoadOlder') }}
          </button>
        </div>
        <div v-if="loading && !messages.length" class="message-skeleton-list" role="status" :aria-label="$t('common.loading')">
          <div v-for="n in 5" :key="n" class="message-skeleton-row">
            <div class="wg-skeleton skeleton-avatar"></div>
            <div class="skeleton-body">
              <div class="wg-skeleton skeleton-head" :style="{ width: `${22 + (n % 3) * 10}%` }"></div>
              <div class="wg-skeleton skeleton-line" :style="{ width: `${65 + (n % 2) * 20}%` }"></div>
              <div v-if="n % 2 === 1" class="wg-skeleton skeleton-line short"></div>
            </div>
          </div>
        </div>
        <div v-else-if="!messages.length && !historyHint" class="empty-state">
          {{ $t('viewer.noMatchingMessages') }}
        </div>
        <div
          v-for="row in rowItems"
          :key="`${row.msg.accountId}\0${row.msg.groupId}\0${row.msg.messageId}`"
          v-memo="[
            row.msg,
            row.msg.delivery ? row.msg.delivery.state : null,
            row.msg.delivery ? row.msg.delivery.error : null,
            row.msg.delivery ? row.msg.localPreview : null,
            row.msg.delivery ? row.msg.assets : null,
            row.msg.delivery ? row.msg.content : null,
            row.msg.delivery ? row.msg.quote : null,
            row.dateDivider,
            row.grouped,
            row.isSelf,
            selectionMode,
            Boolean(selectionMode && selectedMessageIds?.has(String(row.msg.messageId))),
            focusMessageId != null && focusMessageId === String(row.msg.messageId),
            Boolean(row.msg.senderUid && specialFollowUids?.has(String(row.msg.senderUid))),
            locale,
          ]"
          class="message-row"
          :class="{
            selecting: selectionMode,
            selected: selectionMode && selectedMessageIds?.has(String(row.msg.messageId)),
          }"
          @click.capture="onMessageClick($event, row.msg)"
        >
          <div v-if="row.dateDivider" class="date-divider">
            <span>{{ row.dateDivider }}</span>
          </div>
          <input
            v-if="selectionMode"
            class="message-select-checkbox"
            type="checkbox"
            :aria-label="$t('viewer.selectMessageLabel', { id: row.msg.messageId })"
            :checked="selectedMessageIds?.has(String(row.msg.messageId)) ?? false"
            :disabled="!!row.msg.delivery"
            @change="emit('toggle-selection', row.msg)"
          />
          <SystemMessage
            v-if="row.isSystem"
            :message="row.msg"
            :highlighted="focusMessageId != null && focusMessageId === String(row.msg.messageId)"
            @context-menu="onContextMenu"
          />
          <MessageItem
            v-else
            :message="row.msg"
            :highlighted="focusMessageId != null && focusMessageId === String(row.msg.messageId)"
            :grouped="row.grouped"
            :is-self="row.isSelf"
            :is-special-follow="Boolean(row.msg.senderUid && specialFollowUids?.has(String(row.msg.senderUid)))"
            :search-mode="isSearchList"
            @anchor-click="onAnchorClick"
            @view-in-context="emit('view-in-context', $event)"
            @context-menu="onContextMenu"
            @quick-react="onQuickReact"
            @reply="onReply"
            @open-dm="onOpenDm"
          />
        </div>
        <div v-if="relevanceSearch && messages.length > 0 && hasMoreSearch" class="search-load-more-row">
          <button
            type="button"
            class="search-load-more-btn"
            :disabled="loadingMoreSearch"
            @click="emit('load-more-search')"
          >
            {{ loadingMoreSearch ? $t('common.loading') : $t('viewer.searchLoadMore') }}
          </button>
        </div>
      </div>
      <div v-if="specialFollowList.length > 0 || firstUnreadId || browsingContext" class="floating-actions">
        <div v-if="specialFollowList.length > 0" class="special-follow-wrap">
          <div v-if="specialFollowMenuOpen && specialFollowList.length > 1" class="special-follow-popover" role="menu">
            <div class="special-follow-popover-head">
              {{ $t('viewer.specialFollowMenuTitle', { count: specialFollowTotal }) }}
            </div>
            <div class="special-follow-popover-list">
              <button
                v-for="item in specialFollowList"
                :key="item.messageId"
                type="button"
                class="special-follow-popover-item"
                @click="onJumpSpecialFollow(item.messageId)"
              >
                <div class="special-follow-item-head">
                  <strong>{{ item.alias || item.senderName || item.senderUid }}</strong>
                  <span>{{ item.messageTime ? formatTime(item.messageTime) : '' }}</span>
                </div>
                <div class="special-follow-item-preview">
                  {{ item.contentPreview || $t('viewer.specialFollowNoText') }}
                </div>
              </button>
            </div>
          </div>
          <div class="special-follow-actions">
            <button type="button" class="special-follow-btn" @click="onJumpSpecialFollow()">
              ★ {{ $t('viewer.specialFollowJump', { count: specialFollowTotal }) }}
            </button>
            <button
              v-if="specialFollowList.length > 1"
              type="button"
              class="special-follow-toggle"
              :aria-expanded="specialFollowMenuOpen"
              :title="$t('viewer.specialFollowMenuToggle')"
              @click="specialFollowMenuOpen = !specialFollowMenuOpen"
            >
              ▾
            </button>
          </div>
        </div>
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

.special-follow-wrap {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
}

.special-follow-actions {
  display: inline-flex;
  align-items: stretch;
  border-radius: 14px;
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--color-warn) 48%, transparent);
  background: var(--color-surface);
  box-shadow: var(--shadow-card);
}

.special-follow-btn,
.special-follow-toggle {
  border: 0;
  background: var(--color-warn-soft);
  color: var(--color-warn);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  padding: 6px 11px;
}

.special-follow-toggle {
  border-left: 1px solid color-mix(in srgb, var(--color-warn) 35%, transparent);
  padding: 6px 9px;
}

.special-follow-btn:hover,
.special-follow-toggle:hover {
  background: color-mix(in srgb, var(--color-warn) 24%, transparent);
}

.special-follow-popover {
  width: min(320px, calc(100vw - 40px));
  max-height: 280px;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
  box-shadow: var(--shadow-card);
  overflow: hidden;
}

.special-follow-popover-head {
  padding: 8px 10px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--color-muted);
  background: var(--color-wash);
  border-bottom: 1px solid var(--color-line);
}

.special-follow-popover-list {
  overflow-y: auto;
  display: grid;
}

.special-follow-popover-item {
  border: 0;
  border-bottom: 1px solid var(--color-line);
  background: transparent;
  padding: 8px 10px;
  text-align: left;
  cursor: pointer;
  display: grid;
  gap: 3px;
}

.special-follow-popover-item:last-child {
  border-bottom: 0;
}

.special-follow-popover-item:hover {
  background: var(--color-wash);
}

.special-follow-item-head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}

.special-follow-item-head span {
  color: var(--color-muted);
  font-size: 11px;
}

.special-follow-item-preview {
  font-size: 12px;
  color: var(--color-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
  padding: 0 clamp(12px, 2vw, 28px);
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
  margin: 0 calc(-1 * clamp(12px, 2vw, 28px));
}

.empty-state {
  display: grid;
  min-height: 200px;
  place-items: center;
  color: var(--color-muted);
  font-size: 13px;
}

.message-skeleton-list {
  display: grid;
  gap: 16px;
  padding: 20px 0;
}

.message-skeleton-row {
  display: grid;
  grid-template-columns: 36px minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}

.skeleton-avatar {
  width: 36px;
  height: 36px;
  border-radius: 50%;
}

@media (max-width: 640px) {
  .message-skeleton-row {
    grid-template-columns: 30px minmax(0, 1fr);
    gap: 8px;
  }

  .skeleton-avatar {
    width: 30px;
    height: 30px;
  }
}

.skeleton-body {
  display: grid;
  gap: 7px;
  padding-top: 2px;
}

.skeleton-head {
  height: 11px;
}

.skeleton-line {
  height: 13px;
}

.skeleton-line.short {
  width: 42%;
}

.search-load-more-row {
  display: flex;
  justify-content: center;
  padding: 14px 0 22px;
}

.search-load-more-btn {
  padding: 7px 18px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition:
    border-color 140ms ease,
    background 140ms ease,
    color 140ms ease;
}

.search-load-more-btn:hover:not(:disabled) {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.search-load-more-btn:disabled {
  opacity: 0.6;
  cursor: wait;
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
