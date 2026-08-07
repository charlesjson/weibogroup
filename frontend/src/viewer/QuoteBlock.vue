<script setup lang="ts">
import { computed } from 'vue';
import { parseWeiboEmoji } from '../utils/weibo-emoji';

export interface ParsedQuote {
  sender: string | null;
  text: string;
  nested: ParsedQuote | null;
  messageId?: string | null;
}

const props = defineProps<{
  quotedBy: string | null;
  quote: ParsedQuote;
}>();

const URL_RE = /https?:\/\/[^\s"'<>）)]+/g;

interface TextSegment { text: string; href?: string }

const bodySegments = computed<TextSegment[]>(() => {
  const text = parseWeiboEmoji(props.quote.text);
  const segments: TextSegment[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(URL_RE)) {
    if (match.index! > lastIndex) segments.push({ text: text.slice(lastIndex, match.index!) });
    segments.push({ text: match[0], href: match[0] });
    lastIndex = match.index! + match[0].length;
  }
  if (lastIndex < text.length) segments.push({ text: text.slice(lastIndex) });
  return segments;
});
</script>

<template>
  <div class="quote-block">
    <div v-if="quotedBy" class="quote-header">
      <span class="quote-sender">@{{ quotedBy }}</span>
    </div>
    <div class="quote-body">
      <template v-for="(seg, i) in bodySegments" :key="i">
        <a v-if="seg.href" :href="seg.href" target="_blank" rel="noreferrer noopener">{{ seg.text }}</a>
        <template v-else>{{ seg.text }}</template>
      </template>
    </div>
    <div v-if="quote.nested" class="quote-nested">
      <QuoteBlock :quoted-by="quote.sender" :quote="quote.nested" />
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

.quote-header {
  margin-bottom: 2px;
}

.quote-sender {
  color: var(--color-accent);
  font-weight: 600;
  font-size: 11.5px;
}

.quote-body {
  color: var(--color-muted);
  white-space: pre-wrap;
}

.quote-body a {
  color: var(--color-accent);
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
