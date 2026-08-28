<script setup lang="ts">
import { computed } from 'vue';
import type { Quote } from '../types';
import type { SearchHighlight } from '../types';
import type {
  HighlightedWeiboSegment,
  HighlightTextPart,
  SearchHighlightSource,
} from '../utils/search-highlights';
import {
  highlightWeiboSegments,
  highlightTextParts,
  projectContentHighlights,
  projectQuoteSenderHighlights,
  quoteChildSource,
} from '../utils/search-highlights';

const props = defineProps<{
  quotedBy: string | null;
  quote: Quote;
  sourceMessageId?: string | null;
  /** Offsets into the parent message's raw content; projected per quote node. */
  highlights?: readonly SearchHighlight[];
  /** Exact raw envelope for this quote node, when available. */
  source?: SearchHighlightSource;
  /** Exact raw envelope containing this node's visible sender prefix. */
  senderSource?: SearchHighlightSource;
}>();
const emit = defineEmits<{
  (e: 'source-click', messageId: string): void;
}>();

function onSourceClick(event: MouseEvent): void {
  if (!props.sourceMessageId) return;
  event.preventDefault();
  emit('source-click', props.sourceMessageId);
}

const bodySegments = computed<HighlightedWeiboSegment[]>(() => highlightWeiboSegments(
  props.quote.text,
  projectContentHighlights(props.quote.text, props.highlights, props.source),
));
const senderLabel = computed<string>(() => props.quotedBy ? `@${props.quotedBy}` : '');
const senderParts = computed<HighlightTextPart[]>(() => highlightTextParts(
  senderLabel.value,
  projectQuoteSenderHighlights(
    senderLabel.value,
    props.highlights,
    props.senderSource,
  ),
  'content',
));
const nestedSource = computed<SearchHighlightSource | undefined>(() => (
  props.quote.nested ? quoteChildSource(props.source) : undefined
));
</script>

<template>
  <div class="quote-block">
    <div class="quote-line">
      <span v-if="quotedBy" class="quote-sender">
        <template v-for="(part, i) in senderParts" :key="i">
          <mark v-if="part.highlighted" class="search-term-highlight">{{ part.text }}</mark>
          <template v-else>{{ part.text }}</template>
        </template>
      </span>
      <span v-if="quotedBy" class="quote-separator">：</span>
      <span class="quote-body">
        <template v-for="(seg, i) in bodySegments" :key="i">
          <a v-if="seg.href" :class="{ 'search-term-highlight': seg.highlighted }" :href="seg.href" target="_blank" rel="noreferrer noopener">{{ seg.text }}</a>
          <img v-else-if="seg.img" class="weibo-emoji" :class="{ 'search-term-highlight': seg.highlighted }" :src="seg.img" :alt="seg.alt ?? seg.text" loading="lazy" />
          <mark v-else-if="seg.highlighted" class="search-term-highlight">{{ seg.text }}</mark>
          <template v-else>{{ seg.text }}</template>
        </template>
      </span>
      <button
        v-if="sourceMessageId"
        type="button"
        class="quote-source"
        :title="$t('viewer.quotedMessageLink')"
        :aria-label="$t('viewer.quotedMessageLink')"
        @click="onSourceClick"
      >↗</button>
    </div>
    <div v-if="quote.nested" class="quote-nested">
      <QuoteBlock
        :quoted-by="quote.sender || quote.senderUid || null"
        :quote="quote.nested"
        :source-message-id="quote.messageId"
        :highlights="highlights"
        :source="nestedSource"
        :sender-source="source"
        @source-click="emit('source-click', $event)"
      />
    </div>
  </div>
</template>

<style scoped>
.quote-block {
  border-left: 3px solid var(--color-line);
  padding: 4px 10px;
  margin: 4px 0;
  background: color-mix(in srgb, var(--color-bg) 50%, transparent);
  border-radius: 0 4px 4px 0;
  font-size: 12.5px;
  line-height: 1.7;
  overflow-wrap: anywhere;
}

.quote-line {
  color: var(--color-muted);
  white-space: pre-wrap;
}

.quote-sender {
  color: var(--color-accent);
  font-weight: 600;
  font-size: 11.5px;
}

.quote-separator {
  color: var(--color-muted);
  font-weight: 500;
}

.quote-body {
  display: inline;
}

.quote-body a {
  color: var(--color-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.quote-source {
  display: inline-block;
  padding: 0;
  border: 0;
  background: transparent;
  margin-left: 5px;
  color: var(--color-accent);
  font-family: inherit;
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
  text-decoration: none;
  cursor: pointer;
}

.quote-source:hover {
  text-decoration: underline;
  text-underline-offset: 2px;
}

.quote-nested {
  margin-top: 4px;
}

.quote-nested .quote-block {
  font-size: 11.5px;
  opacity: 0.92;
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
</style>
