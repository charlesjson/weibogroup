<script lang="ts">
import { reactive } from 'vue';
import type { ShortUrlInfo } from '../types';

// Module-level cache shared across message rows so repeated t.cn links resolve once per account.
const shortUrlCache = reactive<Record<string, ShortUrlInfo>>({});
</script>

<script setup lang="ts">
import { ref } from 'vue';
import { proxiedAssetUrl, safeAssetLink } from '../utils/assets';
import { localizedError } from '../utils/api';
import { isWeiboShortUrl } from '../utils/weibo-emoji';
import { resolveShortUrl } from '../api/messages';
import type { HighlightedWeiboSegment } from '../utils/search-highlights';

const props = defineProps<{
  segments: readonly HighlightedWeiboSegment[];
  accountId: string;
  compactLinks?: boolean;
}>();

const emit = defineEmits<{
  (e: 'short-url-resolved', info: ShortUrlInfo): void;
}>();

const failedDynamicEmojiUrls = ref<Set<string>>(new Set());
const failedEmojiImgUrls = ref<Set<string>>(new Set());
const resolvingShortUrls = ref<Record<string, boolean>>({});
const shortUrlErrors = ref<Record<string, string>>({});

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

function isExternalImg(url: string): boolean {
  return /^https?:\/\//iu.test(url);
}

function onEmojiImgError(url: string): void {
  if (!url || failedEmojiImgUrls.value.has(url)) return;
  failedEmojiImgUrls.value = new Set(failedEmojiImgUrls.value).add(url);
}

function shortUrlCacheKey(url: string): string {
  return `${props.accountId}\0${url}`;
}

function canResolveShortUrl(url: string | undefined): boolean {
  return Boolean(url && props.accountId && !props.compactLinks && isWeiboShortUrl(url));
}

function resolvedShortUrl(url: string): ShortUrlInfo | undefined {
  return shortUrlCache[shortUrlCacheKey(url)];
}

function safeResolvedHref(info: ShortUrlInfo): string {
  return safeAssetLink(info.urlLong, false);
}

function resolvedTitleTooltip(info: ShortUrlInfo): string {
  const parts: string[] = [];
  if (info.title) parts.push(info.title);
  if (info.description) parts.push(info.description);
  if (info.urlLong) parts.push(info.urlLong);
  return parts.join('\n');
}

function isResolvingShortUrl(url: string): boolean {
  return Boolean(resolvingShortUrls.value[shortUrlCacheKey(url)]);
}

function shortUrlError(url: string): string {
  return shortUrlErrors.value[shortUrlCacheKey(url)] ?? '';
}

async function onResolveShortUrl(url: string): Promise<void> {
  if (!props.accountId || !isWeiboShortUrl(url)) return;
  const key: string = shortUrlCacheKey(url);
  if (resolvingShortUrls.value[key] || shortUrlCache[key]) return;
  resolvingShortUrls.value = { ...resolvingShortUrls.value, [key]: true };
  if (shortUrlErrors.value[key]) {
    const nextErrors = { ...shortUrlErrors.value };
    delete nextErrors[key];
    shortUrlErrors.value = nextErrors;
  }
  try {
    const info: ShortUrlInfo = await resolveShortUrl(props.accountId, url);
    shortUrlCache[key] = info;
    emit('short-url-resolved', info);
  } catch (err: unknown) {
    shortUrlErrors.value = {
      ...shortUrlErrors.value,
      [key]: localizedError(err),
    };
  } finally {
    const nextResolving = { ...resolvingShortUrls.value };
    delete nextResolving[key];
    resolvingShortUrls.value = nextResolving;
  }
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
      <template v-else-if="seg.href">
        <a
          :class="{ 'search-term-highlight': seg.highlighted }"
          :href="seg.href"
          :title="compactLinks ? seg.href : undefined"
          :data-compact="compactLinks || undefined"
          target="_blank"
          rel="noreferrer noopener"
          >{{ compactLinks ? $t('viewer.webLink') : seg.text }}</a
        >
        <template v-if="canResolveShortUrl(seg.href)">
          <template v-if="resolvedShortUrl(seg.href)">
            <a
              v-if="safeResolvedHref(resolvedShortUrl(seg.href)!)"
              class="short-url-resolved"
              :href="safeResolvedHref(resolvedShortUrl(seg.href)!)"
              :title="resolvedTitleTooltip(resolvedShortUrl(seg.href)!)"
              target="_blank"
              rel="noreferrer noopener"
              @click.stop
              >↗ {{ resolvedShortUrl(seg.href)!.title || resolvedShortUrl(seg.href)!.urlLong }}</a
            >
            <span
              v-else
              class="short-url-resolved"
              :title="resolvedTitleTooltip(resolvedShortUrl(seg.href)!)"
              >{{ resolvedShortUrl(seg.href)!.title || resolvedShortUrl(seg.href)!.urlLong }}</span
            >
          </template>
          <template v-else>
            <button
              type="button"
              class="short-url-resolve-btn"
              :disabled="isResolvingShortUrl(seg.href)"
              :title="shortUrlError(seg.href) || $t('viewer.resolveShortUrl')"
              :aria-label="$t('viewer.resolveShortUrl')"
              @click.stop.prevent="onResolveShortUrl(seg.href)"
            >
              {{ isResolvingShortUrl(seg.href) ? $t('viewer.resolvingShortUrl') : $t('viewer.resolveShortUrlShort') }}
            </button>
            <span v-if="shortUrlError(seg.href)" class="short-url-error" role="status">{{
              shortUrlError(seg.href)
            }}</span>
          </template>
        </template>
      </template>
      <template v-else-if="seg.img">
        <mark v-if="failedEmojiImgUrls.has(seg.img) && seg.highlighted" class="search-term-highlight">{{
          seg.text
        }}</mark>
        <template v-else-if="failedEmojiImgUrls.has(seg.img)">{{ seg.text }}</template>
        <img
          v-else
          class="weibo-emoji"
          :class="{ 'search-term-highlight': seg.highlighted }"
          :src="seg.img"
          :alt="seg.alt ?? seg.text"
          :referrerpolicy="isExternalImg(seg.img) ? 'no-referrer' : undefined"
          loading="lazy"
          @error="onEmojiImgError(seg.img)"
        />
      </template>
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

.weibo-content-segments .short-url-resolve-btn {
  display: inline-flex;
  align-items: center;
  margin-left: 5px;
  padding: 0 6px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-surface-subtle);
  color: var(--color-muted);
  font-size: 11px;
  line-height: 1.6;
  cursor: pointer;
  vertical-align: baseline;
}

.weibo-content-segments .short-url-resolve-btn:hover:not(:disabled) {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.weibo-content-segments .short-url-resolve-btn:disabled {
  opacity: 0.65;
  cursor: wait;
}

.weibo-content-segments .short-url-resolved {
  display: inline-block;
  margin-left: 6px;
  padding: 0 7px;
  border: 1px solid color-mix(in srgb, var(--color-accent) 28%, var(--color-line));
  border-radius: 999px;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-size: 11.5px;
  line-height: 1.6;
  text-decoration: none;
  max-width: min(36ch, 100%);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
}

.weibo-content-segments .short-url-resolved:hover {
  text-decoration: underline;
}

.weibo-content-segments .short-url-error {
  margin-left: 5px;
  color: var(--color-danger);
  font-size: 11px;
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
