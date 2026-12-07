<script setup lang="ts">
import { computed } from 'vue';
import WeiboContentSegments from './WeiboContentSegments.vue';
import { highlightWeiboSegments, type HighlightedWeiboSegment } from '../utils/search-highlights';
import { splitWeiboReposts, type WeiboShare, type WeiboRepostLine } from '../utils/weibo-share';
import { proxiedAvatarUrl } from '../utils/assets';

type RenderedRepostLine = WeiboRepostLine & { segments: HighlightedWeiboSegment[] };

const props = defineProps<{ share: WeiboShare; accountId: string }>();
const lines = computed<RenderedRepostLine[]>(() =>
  props.share.texts.flatMap(splitWeiboReposts).map((line) => ({
    ...line,
    segments: highlightWeiboSegments(line.text, undefined),
  })),
);
const quotes = computed<(WeiboShare['quotes'][number] & { lines: RenderedRepostLine[] })[]>(() =>
  props.share.quotes.map((quote) => ({
    ...quote,
    lines: splitWeiboReposts(quote.text).map((line) => ({
      ...line,
      segments: highlightWeiboSegments(line.text, undefined),
    })),
  })),
);

function linkLabel(value: string): string {
  try {
    return new URL(value).hostname.replace(/^www\./u, '');
  } catch {
    return value;
  }
}
</script>

<template>
  <section class="weibo-share-card" :aria-label="$t('viewer.weiboShare')">
    <div class="share-header">
      <span class="share-kind">{{ $t('viewer.weiboShare') }}</span>
      <img
        v-if="share.authorAvatarUrl"
        class="share-avatar"
        :src="proxiedAvatarUrl(accountId, share.authorAvatarUrl)"
        alt=""
        loading="lazy"
      />
      <a
        v-if="share.author && share.authorUrl"
        class="share-author"
        :href="share.authorUrl"
        target="_blank"
        rel="noreferrer noopener"
        >{{ share.author }}</a
      >
      <span v-else-if="share.author" class="share-author">{{ share.author }}</span>
      <a class="share-source" :href="share.url" target="_blank" rel="noreferrer noopener" :title="share.url">
        {{ $t('viewer.viewWeibo') }} <span aria-hidden="true">↗</span>
      </a>
    </div>
    <div class="share-content">
      <div
        v-for="(line, index) in lines"
        :key="index"
        class="share-text"
        :class="{ 'share-repost': line.sender }"
      >
        <span v-if="line.sender" class="repost-sender">@{{ line.sender }}：</span>
        <WeiboContentSegments :segments="line.segments" :account-id="accountId" compact-links />
      </div>
      <div v-if="share.truncated" class="share-truncated">{{ $t('viewer.postSummary') }}</div>
      <div v-if="share.images.length" class="share-media"><slot /></div>
      <blockquote
        v-for="(quote, quoteIndex) in quotes"
        :key="quoteIndex"
        class="share-quote"
        :style="quote.depth ? { marginLeft: `${Math.min(quote.depth, 3) * 10}px` } : undefined"
      >
        <div class="quote-header">
          <a
            v-if="quote.author?.url"
            class="quote-author"
            :href="quote.author.url"
            target="_blank"
            rel="noreferrer noopener"
            >@{{ quote.author.name }}</a
          >
          <span v-else>{{ quote.author ? `@${quote.author.name}` : $t('viewer.quotedWeibo') }}</span>
          <a v-if="quote.url" :href="quote.url" target="_blank" rel="noreferrer noopener">
            {{ $t('viewer.viewQuotedWeibo') }} <span aria-hidden="true">↗</span>
          </a>
        </div>
        <div
          v-for="(line, index) in quote.lines"
          :key="index"
          class="share-text"
          :class="{ 'share-repost': line.sender }"
        >
          <span v-if="line.sender" class="repost-sender">@{{ line.sender }}：</span>
          <WeiboContentSegments :segments="line.segments" :account-id="accountId" compact-links />
        </div>
        <div v-if="quote.truncated" class="share-truncated">{{ $t('viewer.postSummary') }}</div>
        <div v-if="quote.images?.length" class="share-media">
          <slot name="quote-media" :images="quote.images" />
        </div>
      </blockquote>
    </div>
    <div v-if="share.links.length" class="share-links">
      <a
        v-for="link in share.links"
        :key="link"
        :href="link"
        target="_blank"
        rel="noreferrer noopener"
        :title="link"
      >
        {{ linkLabel(link) }} <span aria-hidden="true">↗</span>
      </a>
    </div>
  </section>
</template>

<style scoped>
.weibo-share-card {
  flex-basis: 100%;
  width: 100%;
  max-width: 560px;
  min-width: 0;
  border: 1px solid var(--color-line);
  border-radius: 11px;
  background: var(--color-surface);
  box-shadow: var(--shadow-card);
  overflow: hidden;
  color: var(--color-ink);
}

.share-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--color-line);
  background: var(--color-wash);
  font-size: 11px;
}

.share-kind {
  padding: 2px 7px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-panel);
  color: var(--color-muted);
  font-weight: 600;
}
.share-avatar {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  object-fit: cover;
}
.share-author {
  color: inherit;
  font-weight: 600;
  overflow-wrap: anywhere;
  text-decoration: none;
}
a.share-author:hover {
  text-decoration: underline;
}
.share-source {
  margin-left: auto;
  white-space: nowrap;
}
.share-source,
.share-links a {
  color: var(--color-accent);
  text-decoration: none;
}
.share-source:hover,
.share-links a:hover {
  text-decoration: underline;
}
.share-content {
  padding: 12px 14px;
}
.share-media :deep(.assets) {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(140px, 100%), 1fr));
  max-width: 400px;
}
.share-media :deep(.asset-image-wrap) {
  width: 100%;
  min-width: 0;
}
.share-media :deep(.asset-image) {
  max-width: 100%;
  max-height: min(180px, 50dvh);
}
.share-media :deep(.asset-image-wrap:only-child .asset-image) {
  max-height: min(220px, 50dvh);
}

.share-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 13px;
  line-height: 1.8;
}

.share-text + .share-text {
  margin-top: 8px;
}
.share-repost {
  border-left: 2px solid var(--color-line);
  padding-left: 10px;
}
.repost-sender {
  font-weight: 600;
  color: var(--color-accent);
}
.share-quote {
  margin: 14px 0 0;
  padding: 12px 14px;
  border-left: 3px solid color-mix(in srgb, var(--color-accent) 42%, var(--color-line));
  border-radius: 0 7px 7px 0;
  background: var(--color-wash);
}
.share-quote:first-child {
  margin-top: 0;
}
.quote-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  margin-bottom: 8px;
  color: var(--color-muted);
  font-size: 11px;
}
.quote-header a {
  margin-left: auto;
  color: var(--color-accent);
  text-decoration: none;
}
.quote-header a:hover {
  text-decoration: underline;
}
.quote-header .quote-author {
  margin-left: 0;
  color: var(--color-ink);
  font-weight: 600;
}
.share-truncated {
  margin-top: 8px;
  color: var(--color-muted);
  font-size: 11px;
}
.share-media {
  margin-top: 12px;
}
.share-media:first-child {
  margin-top: 0;
}
.share-links {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  padding: 0 14px 12px;
  font-size: 11px;
}

@media (max-width: 480px) {
  .share-header {
    padding: 8px 10px;
  }
  .share-content {
    padding: 10px;
  }
  .share-quote {
    padding: 10px;
  }
}
</style>
