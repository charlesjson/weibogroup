<script setup lang="ts">
import { ref } from 'vue';
import { proxiedAssetUrl } from '../utils/assets';
import type { HighlightedWeiboSegment } from '../utils/search-highlights';

const props = defineProps<{
  segments: readonly HighlightedWeiboSegment[];
  accountId: string;
  compactLinks?: boolean;
}>();

const failedDynamicEmojiUrls = ref<Set<string>>(new Set());

function dynamicSourceUrl(segment: HighlightedWeiboSegment): string {
  return segment.dynamicEmojiUrl ?? '';
}

function proxiedDynamicImageUrl(segment: HighlightedWeiboSegment): string {
  return proxiedAssetUrl(props.accountId, dynamicSourceUrl(segment));
}

function onDynamicEmojiError(url: string): void {
  if (!url || failedDynamicEmojiUrls.value.has(url)) return;
  failedDynamicEmojiUrls.value = new Set(failedDynamicEmojiUrls.value).add(url);
}
</script>

<template>
  <span class="weibo-content-segments">
    <template v-for="(seg, i) in segments" :key="i">
      <template v-if="seg.dynamicEmojiUrl && seg.href">
        <a
          v-if="failedDynamicEmojiUrls.has(dynamicSourceUrl(seg))"
          class="weibo-dynamic-emoji"
          :class="{ 'search-term-highlight': seg.highlighted }"
          :href="dynamicSourceUrl(seg)"
          target="_blank"
          rel="noreferrer noopener"
          >{{ seg.text }}</a
        >
        <a
          v-else
          class="weibo-dynamic-emoji weibo-dynamic-emoji-image"
          :class="{ 'search-term-highlight': seg.highlighted }"
          :href="dynamicSourceUrl(seg)"
          target="_blank"
          rel="noreferrer noopener"
        >
          <img
            class="weibo-emoji"
            :class="{ 'search-term-highlight': seg.highlighted }"
            :src="proxiedDynamicImageUrl(seg)"
            :alt="seg.alt ?? '微博动态表情'"
            loading="lazy"
            @error="onDynamicEmojiError(dynamicSourceUrl(seg))"
          />
        </a>
      </template>
      <a
        v-else-if="seg.href"
        :class="{ 'search-term-highlight': seg.highlighted }"
        :href="seg.href"
        :title="compactLinks ? seg.href : undefined"
        :data-compact="compactLinks || undefined"
        target="_blank"
        rel="noreferrer noopener"
        >{{ compactLinks ? $t('viewer.webLink') : seg.text }}</a
      >
      <img
        v-else-if="seg.img"
        class="weibo-emoji"
        :class="{ 'search-term-highlight': seg.highlighted }"
        :src="seg.img"
        :alt="seg.alt ?? seg.text"
        loading="lazy"
      />
      <mark v-else-if="seg.highlighted" class="search-term-highlight">{{ seg.text }}</mark>
      <template v-else>{{ seg.text }}</template>
    </template>
  </span>
</template>

<style scoped>
.weibo-content-segments a {
  color: var(--color-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.weibo-content-segments a:hover {
  color: var(--color-accent);
}

.weibo-content-segments a[data-compact] {
  display: inline-block;
  margin: 0 3px;
  padding: 0 6px;
  border-radius: 4px;
  background: var(--color-accent-soft);
  font-size: 11px;
  line-height: 1.7;
  text-decoration: none;
  vertical-align: baseline;
}

.weibo-content-segments .weibo-dynamic-emoji-image {
  display: inline-block;
  line-height: 1;
  text-decoration: none;
  vertical-align: middle;
}

.weibo-content-segments .weibo-dynamic-emoji-image .weibo-emoji {
  width: 64px;
  height: 64px;
  max-width: min(160px, 100%);
  max-height: 160px;
  vertical-align: middle;
  border-radius: 6px;
}

.weibo-content-segments .search-term-highlight {
  border-radius: 3px;
  background: color-mix(in srgb, var(--color-accent) 30%, transparent);
  color: inherit;
  padding: 0 1px;
}

.weibo-content-segments img.search-term-highlight {
  outline: 2px solid color-mix(in srgb, var(--color-accent) 48%, transparent);
  outline-offset: 1px;
}
</style>
