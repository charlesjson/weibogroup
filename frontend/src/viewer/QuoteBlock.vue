<script setup lang="ts">
import { computed } from 'vue';
import { parseWeiboEmojiSegments, type WeiboEmojiSegment } from '../utils/weibo-emoji';
import type { Quote } from '../types';

const props = defineProps<{
  quotedBy: string | null;
  quote: Quote;
  sourceMessageId?: string | null;
}>();
const emit = defineEmits<{
  (e: 'source-click', messageId: string): void;
}>();

function onSourceClick(event: MouseEvent): void {
  if (!props.sourceMessageId) return;
  event.preventDefault();
  emit('source-click', props.sourceMessageId);
}

const bodySegments = computed<WeiboEmojiSegment[]>(() => parseWeiboEmojiSegments(props.quote.text));
</script>

<template>
  <div class="quote-block">
    <div class="quote-line">
      <span v-if="quotedBy" class="quote-sender">@{{ quotedBy }}</span>
      <span v-if="quotedBy" class="quote-separator">：</span>
      <span class="quote-body">
        <template v-for="(seg, i) in bodySegments" :key="i">
          <a v-if="seg.href" :href="seg.href" target="_blank" rel="noreferrer noopener">{{ seg.text }}</a>
          <img v-else-if="seg.img" class="weibo-emoji" :src="seg.img" :alt="seg.alt ?? seg.text" loading="lazy" />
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
        :quoted-by="quote.sender"
        :quote="quote.nested"
        :source-message-id="quote.messageId"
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
</style>
