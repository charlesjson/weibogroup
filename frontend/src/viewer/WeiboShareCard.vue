<script setup lang="ts">
import { computed } from 'vue';
import WeiboContentSegments from './WeiboContentSegments.vue';
import { highlightWeiboSegments } from '../utils/search-highlights';
import { splitWeiboReposts, type WeiboShare } from '../utils/weibo-share';

const props = defineProps<{ share: WeiboShare; accountId: string }>();
const lines = computed(() => props.share.texts.flatMap(splitWeiboReposts));
const bodyLines = computed(() => lines.value.filter((line) => !line.sender));
const repostLines = computed(() => lines.value.filter((line) => line.sender));

function linkLabel(value: string): string {
  try { return new URL(value).hostname.replace(/^www\./u, ''); }
  catch { return value; }
}
</script>

<template>
  <section class="weibo-share-card" :aria-label="$t('viewer.weiboShare')">
    <div class="share-header">
      <span class="share-kind">{{ $t('viewer.weiboShare') }}</span>
      <a v-if="share.author && share.authorUrl" class="share-author" :href="share.authorUrl" target="_blank" rel="noreferrer noopener">{{ share.author }}</a>
      <span v-else-if="share.author" class="share-author">{{ share.author }}</span>
      <a class="share-source" :href="share.url" target="_blank" rel="noreferrer noopener" :title="share.url">
        {{ $t('viewer.viewWeibo') }} <span aria-hidden="true">↗</span>
      </a>
    </div>
    <div class="share-content">
      <div v-for="(line, index) in bodyLines" :key="index" class="share-text">
        <WeiboContentSegments :segments="highlightWeiboSegments(line.text, undefined)" :account-id="accountId" compact-links />
      </div>
      <div v-if="share.images.length" class="share-media"><slot /></div>
      <div v-if="repostLines.length" class="share-reposts">
        <div v-for="(line, index) in repostLines" :key="index" class="share-text share-repost">
          <span class="repost-sender">//@{{ line.sender }}：</span>
          <WeiboContentSegments :segments="highlightWeiboSegments(line.text, undefined)" :account-id="accountId" compact-links />
        </div>
      </div>
    </div>
    <div v-if="share.links.length" class="share-links">
      <a v-for="link in share.links" :key="link" :href="link" target="_blank" rel="noreferrer noopener" :title="link">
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
  border-radius: 10px;
  background: var(--color-surface);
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

.share-kind { color: var(--color-muted); }
.share-author { color: inherit; font-weight: 600; overflow-wrap: anywhere; text-decoration: none; }
a.share-author:hover { text-decoration: underline; }
.share-source { margin-left: auto; white-space: nowrap; }
.share-source, .share-links a { color: var(--color-accent); text-decoration: none; }
.share-source:hover, .share-links a:hover { text-decoration: underline; }
.share-content { padding: 12px 14px; }
.share-media :deep(.assets) {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(140px, 100%), 1fr));
  max-width: 400px;
}
.share-media :deep(.asset-image-wrap) { width: 100%; min-width: 0; }
.share-media :deep(.asset-image) {
  width: 100%;
  max-width: 100%;
  height: 180px;
  object-fit: cover;
  object-position: top;
}
.share-media :deep(.asset-image-wrap:only-child .asset-image) { height: 220px; }

.share-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 13px;
  line-height: 1.8;
}

.share-text + .share-text { margin-top: 8px; }
.share-reposts { margin-top: 12px; }
.share-repost { border-left: 2px solid var(--color-line); padding-left: 10px; color: var(--color-muted); font-size: 12px; }
.repost-sender { font-weight: 600; color: var(--color-accent); }
.share-links { display: flex; flex-wrap: wrap; gap: 10px; padding: 0 14px 12px; font-size: 11px; }

@media (max-width: 480px) {
  .share-header { padding: 8px 10px; }
  .share-content { padding: 10px; }
}
</style>
