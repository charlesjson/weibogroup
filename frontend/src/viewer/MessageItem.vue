<script setup lang="ts">
import { computed } from 'vue';
import { formatTime, fallbackAvatar } from '../utils/format';
import { buildMessageUrl } from '../composables/useUrlState';
import { proxiedAvatarUrl } from '../utils/assets';
import AssetRenderer from './AssetRenderer.vue';
import QuoteBlock, { type ParsedQuote } from './QuoteBlock.vue';
import type { Message } from '../types';
import { messageCategoryLabelKey } from '../utils/message-types';
import { parseWeiboEmoji } from '../utils/weibo-emoji';

const props = defineProps<{ message: Message; highlighted: boolean }>();
const emit = defineEmits<{
  (e: 'anchor-click', message: Message): void;
  (e: 'context-menu', event: MouseEvent, message: Message): void;
}>();

const showRecalled = computed(() => Boolean(props.message.isRecalled));
const parsedQuote = computed<ParsedQuote | null>(() => (props.message.quote as ParsedQuote | undefined) ?? null);

function onAnchorClick(event: MouseEvent): void {
  event.preventDefault();
  emit('anchor-click', props.message);
}

function onQuoteSourceClick(messageId: string): void {
  emit('anchor-click', { ...props.message, messageId });
}

interface ContentSegment {
  text: string;
  href?: string;
}

const URL_RE = /https?:\/\/[^\s"'<>）)]+/g;

function segmentsFromText(text: string): ContentSegment[] {
  const parsed = parseWeiboEmoji(text);
  const segments: ContentSegment[] = [];
  let lastIndex = 0;
  for (const match of parsed.matchAll(URL_RE)) {
    if (match.index! > lastIndex) {
      segments.push({ text: parsed.slice(lastIndex, match.index!) });
    }
    segments.push({ text: match[0], href: match[0] });
    lastIndex = match.index! + match[0].length;
  }
  if (lastIndex < parsed.length) {
    segments.push({ text: parsed.slice(lastIndex) });
  }
  return segments;
}

const contentSegments = computed<ContentSegment[]>(() => {
  if (parsedQuote.value) {
    return segmentsFromText(parsedQuote.value.text);
  }
  const raw = props.message.content;
  if (!raw) return [];
  return segmentsFromText(raw);
});

const quoteNested = computed<ParsedQuote | null>(() => parsedQuote.value?.nested ?? null);
const quoteSender = computed<string | null>(() => parsedQuote.value?.sender ?? null);
</script>

<template>
  <article
    :id="`message-${message.messageId}`"
    class="message"
    :class="{ 'message-highlight': highlighted }"
    @contextmenu.prevent="emit('context-menu', $event, message)"
  >
    <img
      class="avatar"
      loading="lazy"
      :src="proxiedAvatarUrl(message.accountId, message.senderAvatarUrl) || fallbackAvatar(message.senderName ?? message.senderUid)"
      :alt="message.senderName ?? message.senderUid ?? $t('viewer.sender')"
    />
    <div>
      <div class="message-head">
        <span class="sender">{{ message.senderName ?? message.senderUid ?? $t('common.unknownSender') }}</span>
        <span class="message-time">{{ formatTime(message.messageTime) }}</span>
        <span class="muted">{{ message.groupName ?? '' }}</span>
        <a
          class="message-anchor"
          :href="buildMessageUrl(message.accountId, message.groupId, message.messageId)"
          :title="$t('viewer.messageLink')"
          @click="onAnchorClick"
        >#</a>
      </div>
      <div class="message-content">
        <QuoteBlock
          v-if="parsedQuote && quoteNested"
          :quoted-by="quoteSender"
          :quote="quoteNested"
          :source-message-id="parsedQuote.messageId"
          :source-href="parsedQuote.messageId ? buildMessageUrl(message.accountId, message.groupId, parsedQuote.messageId) : undefined"
          @source-click="onQuoteSourceClick"
        />
        <template v-if="contentSegments.length">
          <template v-for="(seg, i) in contentSegments" :key="i">
            <a v-if="seg.href" :href="seg.href" target="_blank" rel="noreferrer noopener">{{ seg.text }}</a>
            <template v-else>{{ seg.text }}</template>
          </template>
        </template>
        <template v-else-if="!parsedQuote">
          <span class="message-type-fallback">{{ $t(messageCategoryLabelKey(message)) }}</span>
        </template>
      </div>
      <AssetRenderer :message="message" :assets="message.assets ?? []" />
      <div v-if="showRecalled" class="message-status">{{ $t('viewer.recalled') }}</div>
    </div>
  </article>
</template>

<style scoped>
.message {
  display: grid;
  grid-template-columns: 36px minmax(0, 1fr);
  gap: 12px;
  padding: 13px 0;
  border-bottom: 1px solid color-mix(in srgb, var(--color-line) 62%, transparent);
}

.message:last-child {
  border-bottom: none;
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
