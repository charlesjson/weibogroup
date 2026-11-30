<script setup lang="ts">
import { computed, onBeforeUnmount } from 'vue';
import { formatTime, fallbackAvatar } from '../utils/format';
import { proxiedAvatarUrl } from '../utils/assets';
import AssetRenderer from './AssetRenderer.vue';
import QuoteBlock from './QuoteBlock.vue';
import WeiboContentSegments from './WeiboContentSegments.vue';
import type { Message, Quote } from '../types';
import { messageCategoryLabelKey } from '../utils/message-types';
import { presentMessageAssets } from '../utils/asset-presentation';
import type {
  HighlightedWeiboSegment,
  HighlightTextPart,
  SearchHighlightSource,
} from '../utils/search-highlights';
import {
  highlightSenderParts,
  highlightWeiboSegments,
  projectContentHighlights,
  quoteChildSource,
} from '../utils/search-highlights';

const props = defineProps<{ message: Message; highlighted: boolean }>();
const emit = defineEmits<{
  (e: 'anchor-click', message: Message): void;
  (e: 'context-menu', event: MouseEvent, message: Message): void;
}>();

const showRecalled = computed<boolean>(() => Boolean(props.message.isRecalled));
const parsedQuote = computed<Quote | null>(() => props.message.quote ?? null);
const rootQuoteSource = computed<SearchHighlightSource | undefined>(() => {
  const rawText: string | null = props.message.content;
  return parsedQuote.value && rawText ? { rawText, start: 0 } : undefined;
});
const quoteNestedSource = computed<SearchHighlightSource | undefined>(() =>
  parsedQuote.value?.nested ? quoteChildSource(rootQuoteSource.value) : undefined,
);
const hideContentUrl = computed<boolean>(
  () =>
    !parsedQuote.value &&
    presentMessageAssets(props.message).hideContent &&
    !props.message.search?.highlights.some((highlight) => highlight.field === 'content'),
);

function onAnchorClick(event: MouseEvent): void {
  event.preventDefault();
  emit('anchor-click', props.message);
}

function onQuoteSourceClick(messageId: string): void {
  emit('anchor-click', { ...props.message, messageId });
}

const contentSegments = computed<HighlightedWeiboSegment[]>(() => {
  if (parsedQuote.value) {
    const highlights: ReturnType<typeof projectContentHighlights> = projectContentHighlights(
      parsedQuote.value.text,
      props.message.search?.highlights,
      rootQuoteSource.value,
    );
    return highlightWeiboSegments(parsedQuote.value.text, highlights);
  }
  const raw: string | null = props.message.content;
  if (!raw || hideContentUrl.value) return [];
  return highlightWeiboSegments(raw, props.message.search?.highlights);
});

const senderParts = computed<HighlightTextPart[]>(() =>
  highlightSenderParts(props.message.senderName, props.message.senderUid, props.message.search?.highlights),
);

const quoteNested = computed<Quote | null>(() => parsedQuote.value?.nested ?? null);
const quoteSender = computed<string | null>(
  () => parsedQuote.value?.sender || parsedQuote.value?.senderUid || null,
);

const LONG_PRESS_MS = 500 satisfies number;
const MOVE_TOLERANCE = 10 satisfies number;
let longPressTimer: ReturnType<typeof setTimeout> | null = null;
let longPressOrigin: { x: number; y: number } = { x: 0, y: 0 };

function clearLongPress(): void {
  if (longPressTimer !== null) {
    clearTimeout(longPressTimer);
    longPressTimer = null;
  }
}

function onTouchStart(event: TouchEvent): void {
  if (event.touches.length !== 1) return;
  const touch: Touch = event.touches[0];
  longPressOrigin = { x: touch.clientX, y: touch.clientY };
  clearLongPress();
  longPressTimer = setTimeout(() => {
    longPressTimer = null;
    const evt = { clientX: longPressOrigin.x, clientY: longPressOrigin.y } as MouseEvent;
    emit('context-menu', evt, props.message);
  }, LONG_PRESS_MS);
}

function onTouchMove(event: TouchEvent): void {
  const touch: Touch = event.touches[0];
  if (!touch) return;
  if (
    Math.abs(touch.clientX - longPressOrigin.x) > MOVE_TOLERANCE ||
    Math.abs(touch.clientY - longPressOrigin.y) > MOVE_TOLERANCE
  ) {
    clearLongPress();
  }
}

function onTouchEnd(): void {
  clearLongPress();
}

onBeforeUnmount(clearLongPress);
</script>

<template>
  <article
    :id="`message-${message.messageId}`"
    class="message"
    :class="{ 'message-highlight': highlighted }"
    @contextmenu.prevent="emit('context-menu', $event, message)"
    @touchstart.passive="onTouchStart"
    @touchmove.passive="onTouchMove"
    @touchend="onTouchEnd"
    @touchcancel="onTouchEnd"
  >
    <img
      class="avatar"
      loading="lazy"
      :src="
        proxiedAvatarUrl(message.accountId, message.senderAvatarUrl) ||
        fallbackAvatar(message.senderName ?? message.senderUid)
      "
      :alt="message.senderName ?? message.senderUid ?? $t('viewer.sender')"
    />
    <div>
      <div class="message-head">
        <span class="sender">
          <template v-if="senderParts.length">
            <template v-for="(part, i) in senderParts" :key="i">
              <mark v-if="part.highlighted" class="search-term-highlight">{{ part.text }}</mark>
              <template v-else>{{ part.text }}</template>
            </template>
          </template>
          <template v-else>{{ $t('common.unknownSender') }}</template>
        </span>
        <span class="message-time">{{ formatTime(message.messageTime) }}</span>
        <span class="muted">{{ message.groupName ?? '' }}</span>
        <button
          v-if="!message.delivery"
          type="button"
          class="message-anchor"
          :title="$t('viewer.messageLink')"
          @click="onAnchorClick"
        >
          #
        </button>
      </div>
      <div class="message-content">
        <template v-if="message.localPreview">
          <img
            v-if="message.localPreview.kind === 'image'"
            class="outbox-preview"
            :src="message.localPreview.url"
            :alt="message.localPreview.name"
          />
          <video v-else class="outbox-preview" :src="message.localPreview.url" controls />
        </template>
        <QuoteBlock
          v-if="parsedQuote && quoteNested"
          :account-id="message.accountId"
          :quoted-by="quoteSender"
          :quote="quoteNested"
          :source-message-id="parsedQuote.messageId"
          :highlights="message.search?.highlights"
          :source="quoteNestedSource"
          :sender-source="rootQuoteSource"
          @source-click="onQuoteSourceClick"
        />
        <template v-if="contentSegments.length">
          <WeiboContentSegments :segments="contentSegments" :account-id="message.accountId" />
        </template>
        <template v-else-if="!parsedQuote && !message.localPreview && !hideContentUrl">
          <span class="message-type-fallback">{{ $t(messageCategoryLabelKey(message)) }}</span>
        </template>
      </div>
      <div v-if="message.delivery" class="delivery-status" :data-state="message.delivery.state" role="status">
        {{ $t(`viewer.delivery.${message.delivery.state}`) }}
        <span v-if="message.delivery.error"> · {{ message.delivery.error }}</span>
        <button
          v-if="message.delivery.state === 'failed' || message.delivery.state === 'unknown'"
          type="button"
          @click="message.delivery.retry()"
        >
          {{
            $t(
              message.delivery.state === 'unknown' ? 'viewer.delivery.retryUnknown' : 'viewer.delivery.retry',
            )
          }}
        </button>
      </div>
      <AssetRenderer :message="message" :assets="message.assets ?? []" />
      <div v-if="showRecalled" class="message-status">{{ $t('viewer.recalled') }}</div>
    </div>
  </article>
</template>

<style scoped>
.outbox-preview {
  max-width: 100%;
  max-height: 240px;
  border-radius: 8px;
}
.delivery-status {
  color: var(--color-muted);
  font-size: 12px;
  margin-top: 8px;
  overflow-wrap: anywhere;
}
.delivery-status[data-state='failed'],
.delivery-status[data-state='unknown'] {
  color: var(--color-danger);
}
.delivery-status button {
  margin-left: 8px;
  cursor: pointer;
  text-decoration: underline;
}
.message {
  display: grid;
  grid-template-columns: 36px minmax(0, 1fr);
  gap: 12px;
  padding: 13px 0;
  border-bottom: 1px solid color-mix(in srgb, var(--color-line) 62%, transparent);
}

.message-highlight {
  background: linear-gradient(90deg, color-mix(in srgb, var(--color-accent) 11%, transparent), transparent);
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
  font-size: 12.5px;
}

.message-time {
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10px;
}

.muted {
  color: var(--color-muted);
  font-size: 11px;
}

.message-anchor {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--color-accent);
  font-family: inherit;
  text-decoration: none;
  font-size: 12px;
  font-weight: 500;
  opacity: 0;
  transition: opacity 140ms ease;
  margin-left: 1px;
  cursor: pointer;
}

.message:hover .message-anchor {
  opacity: 1;
}

.message-anchor:hover {
  text-decoration: underline;
}

.message-content {
  margin-top: 4px;
  max-width: 72ch;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 13.5px;
  line-height: 1.8;
}

.message-content a {
  color: var(--color-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.message-content a:hover {
  color: var(--color-accent);
}

.search-term-highlight {
  border-radius: 3px;
  background: color-mix(in srgb, var(--color-accent) 30%, transparent);
  color: inherit;
  padding: 0 1px;
}

img.search-term-highlight {
  outline: 2px solid color-mix(in srgb, var(--color-accent) 48%, transparent);
  outline-offset: 1px;
}

.message-type-fallback {
  color: var(--color-muted);
  font-style: italic;
}

.message-status {
  margin-top: 6px;
  color: var(--color-danger);
  font-size: 11px;
  font-weight: 500;
  text-align: right;
}
</style>
