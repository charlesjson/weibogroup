<script setup lang="ts">
import { computed, onBeforeUnmount } from 'vue';
import { formatTime, fallbackAvatar, formatBytes } from '../utils/format';
import { fileExtBadge } from '../utils/clipboard';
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

const props = withDefaults(
  defineProps<{
    message: Message;
    highlighted: boolean;
    grouped?: boolean;
    isSelf?: boolean;
    isSpecialFollow?: boolean;
    searchMode?: boolean;
  }>(),
  { grouped: false, isSelf: false, isSpecialFollow: false, searchMode: false },
);

const emit = defineEmits<{
  (e: 'anchor-click', message: Message): void;
  (e: 'view-in-context', message: Message): void;
  (e: 'context-menu', event: MouseEvent, message: Message): void;
  (e: 'quick-react', message: Message, attitude: string, cancel: boolean): void;
  (e: 'reply', message: Message): void;
  (e: 'open-dm', message: Message): void;
  (e: 'refetch-quote', message: Message, sourceMessageId: string): void;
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
const assetPresentation = computed<ReturnType<typeof presentMessageAssets>>(() =>
  presentMessageAssets(props.message),
);
const hasRenderableAssets = computed<boolean>(
  () =>
    assetPresentation.value.assets.length > 0 ||
    Boolean(assetPresentation.value.share) ||
    Boolean(assetPresentation.value.shares?.length),
);
const hideContentUrl = computed<boolean>(
  () =>
    !parsedQuote.value &&
    assetPresentation.value.hideContent &&
    !props.message.search?.highlights.some((highlight) => highlight.field === 'content'),
);

function onAnchorClick(event: MouseEvent): void {
  event.preventDefault();
  emit('anchor-click', props.message);
}

function onViewInContextClick(event: MouseEvent): void {
  event.preventDefault();
  event.stopPropagation();
  emit('view-in-context', props.message);
}

function onQuoteSourceClick(messageId: string): void {
  emit('anchor-click', { ...props.message, messageId });
}

function onQuoteRefetch(messageId: string): void {
  emit('refetch-quote', props.message, messageId);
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
const hasBubbleContent = computed<boolean>(() =>
  Boolean(
    props.message.localPreview ||
      (parsedQuote.value && quoteNested.value) ||
      contentSegments.value.length > 0 ||
      (!parsedQuote.value && !props.message.localPreview && !hideContentUrl.value),
  ),
);

const searchMatchBadge = computed<{
  kind: 'semantic' | 'hybrid';
  percent: number | null;
  lexicalScore: number | null;
  semanticScore: number | null;
} | null>(() => {
  const s = props.message.search;
  if (!s) return null;
  const source = s.matchSource ?? s.mode;
  if (source !== 'semantic' && source !== 'hybrid') return null;
  const sim = typeof s.semanticScore === 'number' && Number.isFinite(s.semanticScore) ? s.semanticScore : null;
  const percent = sim !== null ? Math.max(0, Math.min(100, Math.round(sim * 100))) : null;
  return {
    kind: source,
    percent,
    lexicalScore: s.lexicalScore,
    semanticScore: sim,
  };
});

const FAB_REACTIONS: Array<{ emoji: string; value: string }> = [
  { emoji: '👍', value: '赞' },
  { emoji: '😄', value: '哈哈' },
  { emoji: '❤️', value: '心' },
];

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
    :class="{
      'message-highlight': highlighted,
      grouped,
      'is-self': isSelf,
    }"
    @contextmenu.prevent="emit('context-menu', $event, message)"
    @touchstart.passive="onTouchStart"
    @touchmove.passive="onTouchMove"
    @touchend="onTouchEnd"
    @touchcancel="onTouchEnd"
  >
    <div
      v-if="!showRecalled && !message.delivery"
      class="message-fab"
      role="toolbar"
      :aria-label="$t('viewer.quickActions')"
    >
      <button
        v-for="r in FAB_REACTIONS"
        :key="r.value"
        type="button"
        class="fab-btn"
        :title="$t('viewer.reactionHint', { label: `${r.emoji} ${r.value}` })"
        @click.stop="emit('quick-react', message, r.value, $event.shiftKey)"
      >
        {{ r.emoji }}
      </button>
      <span class="fab-sep" aria-hidden="true"></span>
      <button
        type="button"
        class="fab-btn"
        :title="$t('viewer.replyToMessage')"
        :aria-label="$t('viewer.replyToMessage')"
        @click.stop="emit('reply', message)"
      >
        ↩
      </button>
      <button
        v-if="message.senderUid && !isSelf"
        type="button"
        class="fab-btn"
        :title="$t('viewer.sendDirectMessage')"
        :aria-label="$t('viewer.sendDirectMessage')"
        @click.stop="emit('open-dm', message)"
      >
        ✉
      </button>
      <button
        type="button"
        class="fab-btn"
        :title="$t('viewer.moreActions')"
        :aria-label="$t('viewer.moreActions')"
        @click.stop="emit('context-menu', $event, message)"
      >
        ⋯
      </button>
    </div>

    <div v-if="grouped" class="grouped-gutter">
      <span class="grouped-time">{{ formatTime(message.messageTime) }}</span>
    </div>
    <img
      v-else
      class="avatar"
      loading="lazy"
      :src="
        proxiedAvatarUrl(message.accountId, message.senderAvatarUrl) ||
        fallbackAvatar(message.senderName ?? message.senderUid)
      "
      :alt="message.senderName ?? message.senderUid ?? $t('viewer.sender')"
    />

    <div class="message-body-col">
      <div v-if="!grouped" class="message-head">
        <span class="sender" :class="{ self: isSelf }">
          <template v-if="senderParts.length">
            <template v-for="(part, i) in senderParts" :key="i">
              <mark v-if="part.highlighted" class="search-term-highlight">{{ part.text }}</mark>
              <template v-else>{{ part.text }}</template>
            </template>
          </template>
          <template v-else>{{ $t('common.unknownSender') }}</template>
        </span>
        <span v-if="isSelf" class="self-pill">{{ $t('viewer.selfBadge') }}</span>
        <span
          v-if="isSpecialFollow"
          class="special-follow-pill"
          :title="$t('viewer.specialFollowBadge')"
          :aria-label="$t('viewer.specialFollowBadge')"
          >★</span
        >
        <span class="message-time">{{ formatTime(message.messageTime) }}</span>
        <span v-if="message.groupName" class="muted">{{ message.groupName }}</span>
        <span
          v-if="searchMatchBadge"
          class="search-match-pill"
          :class="`match-${searchMatchBadge.kind}`"
          :title="
            searchMatchBadge.percent !== null
              ? $t('viewer.searchMatchScoreTooltip', {
                  mode: $t(
                    searchMatchBadge.kind === 'hybrid'
                      ? 'viewer.searchModeHybrid'
                      : 'viewer.searchModeSemantic',
                  ),
                  score: searchMatchBadge.percent,
                })
              : undefined
          "
        >
          {{
            $t(
              searchMatchBadge.kind === 'hybrid'
                ? 'viewer.searchMatchHybrid'
                : 'viewer.searchMatchSemantic',
            )
          }}<template v-if="searchMatchBadge.percent !== null"> {{ searchMatchBadge.percent }}%</template>
        </span>
        <button
          v-if="searchMode && !message.delivery"
          type="button"
          class="message-context-btn"
          @click="onViewInContextClick"
        >
          {{ $t('viewer.viewInContext') }}
        </button>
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

      <div v-if="hasBubbleContent" class="message-content">
        <template v-if="message.localPreview">
          <img
            v-if="message.localPreview.kind === 'image'"
            class="outbox-preview"
            :src="message.localPreview.url"
            :alt="message.localPreview.name"
          />
          <video
            v-else-if="message.localPreview.kind === 'video'"
            class="outbox-preview"
            :src="message.localPreview.url"
            controls
          />
          <div v-else class="outbox-file-preview">
            <span class="outbox-file-ext">{{ fileExtBadge(message.localPreview.name) }}</span>
            <span class="outbox-file-name">
              {{ message.localPreview.name }}
              <small v-if="message.localPreview.sizeBytes">{{ formatBytes(message.localPreview.sizeBytes) }}</small>
            </span>
          </div>
        </template>
        <QuoteBlock
          v-if="parsedQuote && quoteNested"
          :account-id="message.accountId"
          :group-id="message.groupId"
          :quoted-by="quoteSender"
          :quote="quoteNested"
          :source-message-id="parsedQuote.messageId"
          :highlights="message.search?.highlights"
          :source="quoteNestedSource"
          :sender-source="rootQuoteSource"
          @source-click="onQuoteSourceClick"
          @refetch-quote="onQuoteRefetch"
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
      <AssetRenderer
        v-if="hasRenderableAssets"
        :message="message"
        :assets="message.assets ?? []"
        :presentation="assetPresentation"
      />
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

.outbox-file-preview {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  max-width: min(360px, 100%);
  padding: 9px 12px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
  font-size: 13px;
}

.outbox-file-ext {
  flex: 0 0 auto;
  padding: 3px 7px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--color-accent) 14%, transparent);
  color: var(--color-accent);
  font-family: var(--font-family-mono);
  font-size: 11px;
  font-weight: 700;
}

.outbox-file-name {
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--color-ink);
  font-weight: 500;
}

.outbox-file-name small {
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 400;
}

.delivery-status {
  color: var(--color-muted);
  font-size: 12px;
  margin-top: 6px;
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
  --bubble-max-w: var(--bubble-max-w-pct, 82%);
  position: relative;
  display: grid;
  grid-template-columns: 36px minmax(0, 1fr);
  gap: 12px;
  padding: 10px 10px;
  margin: 0 -10px;
  border-radius: 9px;
  transition: background-color 120ms ease;
}

.message:hover {
  background: color-mix(in srgb, var(--color-ink) 3.5%, transparent);
}

.message.is-self {
  grid-template-columns: minmax(0, 1fr) 36px;
}

.message.is-self > .avatar,
.message.is-self > .grouped-gutter {
  grid-column: 2;
  grid-row: 1;
}

.message.is-self > .grouped-gutter {
  justify-content: flex-start;
}

.message.is-self > .message-body-col {
  grid-column: 1;
  grid-row: 1;
  align-items: flex-end;
}

.message-body-col > .message-head {
  max-width: 100%;
}

.message-body-col > .delivery-status,
.message-body-col > .message-status,
.message-body-col > :deep(.assets) {
  max-width: var(--bubble-max-w);
}

.message.is-self > .message-body-col > :deep(.assets) {
  justify-content: flex-end;
}

.message.is-self .message-head {
  flex-direction: row-reverse;
  justify-content: flex-start;
}

.message.is-self .message-content {
  background: var(--bubble-out-bg);
  border-color: var(--bubble-out-border);
  color: var(--bubble-out-text, var(--color-ink));
  border-radius:
    var(--bubble-radius, 14px)
    var(--bubble-corner-radius, 4px)
    var(--bubble-radius, 14px)
    var(--bubble-radius, 14px);
}

.message:hover .message-content {
  border-color: color-mix(in srgb, var(--color-ink) 14%, var(--bubble-in-border));
}

.message.is-self:hover .message-content {
  border-color: color-mix(in srgb, var(--color-accent) 34%, var(--bubble-out-border));
}

.message.is-self .message-fab {
  left: 10px;
  right: auto;
}

.message.is-self .delivery-status,
.message.is-self .message-status {
  text-align: right;
}

.message.grouped {
  padding-top: 2px;
  padding-bottom: 3px;
}

.message.grouped .message-content {
  margin-top: 0;
  border-radius:
    var(--bubble-grouped-corner-radius, 8px)
    var(--bubble-radius, 14px)
    var(--bubble-radius, 14px)
    var(--bubble-radius, 14px);
}

.message.grouped.is-self .message-content {
  border-radius:
    var(--bubble-radius, 14px)
    var(--bubble-grouped-corner-radius, 8px)
    var(--bubble-radius, 14px)
    var(--bubble-radius, 14px);
}

.message-highlight {
  background: color-mix(in srgb, var(--color-accent) 13%, transparent) !important;
  box-shadow: inset 3px 0 0 var(--color-accent);
  animation: message-focus-pulse 2.2s ease-out;
}

@keyframes message-focus-pulse {
  0% {
    background: color-mix(in srgb, var(--color-accent) 26%, transparent);
  }
  100% {
    background: color-mix(in srgb, var(--color-accent) 13%, transparent);
  }
}

.message-fab {
  position: absolute;
  top: -12px;
  right: 10px;
  z-index: 5;
  display: none;
  align-items: center;
  gap: 1px;
  padding: 2px 4px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-panel);
  box-shadow: var(--shadow-card);
  max-width: calc(100% - 20px);
}

@media (hover: hover) {
  .message:hover .message-fab,
  .message:focus-within .message-fab {
    display: inline-flex;
  }
}

.fab-btn {
  width: 26px;
  height: 24px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--color-muted);
  font-size: 13px;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.fab-btn:hover {
  background: var(--color-surface-subtle);
  color: var(--color-ink);
}

.fab-sep {
  width: 1px;
  height: 14px;
  background: var(--color-line);
  margin: 0 2px;
}

.grouped-gutter {
  display: flex;
  align-items: flex-start;
  justify-content: flex-end;
  padding-top: 4px;
}

.special-follow-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 5px;
  height: 16px;
  border-radius: 999px;
  background: var(--color-warn-soft);
  color: var(--color-warn);
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
}

.search-match-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0 6px;
  height: 17px;
  border-radius: 999px;
  font-family: var(--font-family-mono);
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
}

.search-match-pill.match-semantic {
  background: var(--color-semantic-soft);
  color: var(--color-semantic);
}

.search-match-pill.match-hybrid {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.grouped-time {
  font-family: var(--font-family-mono);
  font-size: 10px;
  color: var(--color-muted);
  opacity: 0;
  white-space: nowrap;
  transition: opacity 100ms ease;
}

.message:hover .grouped-time {
  opacity: 0.85;
}

.avatar {
  width: 36px;
  height: 36px;
  border: 1px solid var(--color-line);
  border-radius: 50%;
  background: var(--color-surface-subtle);
  object-fit: cover;
  flex-shrink: 0;
}

.message-body-col {
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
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
  color: var(--color-ink);
}

.sender.self {
  color: var(--color-accent);
}

.self-pill {
  padding: 0 5px;
  border-radius: 4px;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-size: 10px;
  font-weight: 600;
}

.message-time {
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10.5px;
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

.message-context-btn {
  margin-left: auto;
  padding: 2px 8px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-accent);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.4;
  cursor: pointer;
  transition:
    background 140ms ease,
    border-color 140ms ease;
}

.message-context-btn:hover {
  background: var(--color-accent-soft);
  border-color: var(--color-accent);
}

.message-content {
  margin-top: 4px;
  width: fit-content;
  max-width: var(--bubble-max-w);
  padding: var(--bubble-pad-y, 8px) var(--bubble-pad-x, 13px);
  background: var(--bubble-in-bg);
  border: 1px solid var(--bubble-in-border);
  border-radius:
    var(--bubble-corner-radius, 4px)
    var(--bubble-radius, 14px)
    var(--bubble-radius, 14px)
    var(--bubble-radius, 14px);
  box-shadow: var(--bubble-shadow);
  color: var(--bubble-in-text, var(--color-ink));
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: var(--bubble-font-size, 13.5px);
  line-height: var(--bubble-line-height, 1.68);
  text-align: left;
  transition:
    background 140ms ease,
    border-color 140ms ease,
    border-radius 140ms ease,
    box-shadow 140ms ease,
    color 140ms ease;
}

.message-content a,
.message-content :deep(a) {
  color: var(--bubble-in-link, var(--color-accent));
  text-decoration: underline;
  text-underline-offset: 2px;
}

.message.is-self .message-content a,
.message.is-self .message-content :deep(a) {
  color: var(--bubble-out-link, var(--color-accent));
}

.message-content :deep(.quote-block) {
  background: color-mix(in srgb, currentColor 7%, transparent);
  border-left-color: color-mix(in srgb, currentColor 38%, transparent);
}

.message-content :deep(.quote-line),
.message-content :deep(.quote-separator) {
  color: color-mix(in srgb, currentColor 78%, transparent);
}

.message-content :deep(.quote-sender),
.message-content :deep(.quote-source) {
  color: var(--bubble-in-link, var(--color-accent));
}

.message.is-self .message-content :deep(.quote-sender),
.message.is-self .message-content :deep(.quote-source) {
  color: var(--bubble-out-link, var(--color-accent));
}

.message-content :deep(.quote-refetch) {
  color: color-mix(in srgb, currentColor 65%, transparent);
}

.message-content :deep(.quote-body a) {
  color: inherit;
}

.search-term-highlight {
  border-radius: 3px;
  background: var(--color-highlight-bg);
  color: inherit;
  padding: 0 2px;
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-highlight-ring) 55%, transparent);
}

img.search-term-highlight {
  outline: 2px solid var(--color-highlight-ring);
  outline-offset: 1px;
}

.message-type-fallback {
  color: color-mix(in srgb, currentColor 68%, transparent);
  font-style: italic;
}

.message-status {
  margin-top: 4px;
  color: var(--color-danger);
  font-size: 11px;
  font-weight: 500;
}

@media (max-width: 960px) {
  .message {
    gap: 10px;
    padding: 8px;
    margin: 0 -8px;
  }
}

@media (max-width: 640px) {
  .message {
    --bubble-max-w: max(var(--bubble-max-w-pct, 82%), 90%);
    grid-template-columns: 30px minmax(0, 1fr);
    gap: 8px;
    padding: 7px 6px;
    margin: 0 -6px;
  }

  .message.is-self {
    grid-template-columns: minmax(0, 1fr) 30px;
  }

  .avatar {
    width: 30px;
    height: 30px;
  }
}
</style>

<style>
/* Root-attribute-driven bubble style overrides (unscoped so :root[...] selectors compile intact) */
:root[data-bubble-border='none'] .message:hover .message-content,
:root[data-bubble-border='none'] .message.is-self:hover .message-content {
  border-color: transparent;
}

:root[data-bubble-preset='glass'] .message-content {
  backdrop-filter: blur(8px);
}

:root[data-bubble-align='left'] .message.is-self {
  grid-template-columns: 36px minmax(0, 1fr);
}

:root[data-bubble-align='left'] .message.is-self > .avatar,
:root[data-bubble-align='left'] .message.is-self > .grouped-gutter {
  grid-column: 1;
  grid-row: 1;
}

:root[data-bubble-align='left'] .message.is-self > .grouped-gutter {
  justify-content: flex-end;
}

:root[data-bubble-align='left'] .message.is-self > .message-body-col {
  grid-column: 2;
  grid-row: 1;
  align-items: flex-start;
}

:root[data-bubble-align='left'] .message.is-self > .message-body-col > .assets {
  justify-content: flex-start;
}

:root[data-bubble-align='left'] .message.is-self .message-head {
  flex-direction: row;
  justify-content: flex-start;
}

:root[data-bubble-align='left'] .message.is-self .message-content {
  border-radius:
    var(--bubble-corner-radius, 4px)
    var(--bubble-radius, 14px)
    var(--bubble-radius, 14px)
    var(--bubble-radius, 14px);
}

:root[data-bubble-align='left'] .message.grouped.is-self .message-content {
  border-radius:
    var(--bubble-grouped-corner-radius, 8px)
    var(--bubble-radius, 14px)
    var(--bubble-radius, 14px)
    var(--bubble-radius, 14px);
}

:root[data-bubble-align='left'] .message.is-self .message-fab {
  left: auto;
  right: 10px;
}

:root[data-bubble-align='left'] .message.is-self .delivery-status,
:root[data-bubble-align='left'] .message.is-self .message-status {
  text-align: left;
}

@media (max-width: 640px) {
  :root[data-bubble-align='left'] .message.is-self {
    grid-template-columns: 30px minmax(0, 1fr);
  }
}
</style>
