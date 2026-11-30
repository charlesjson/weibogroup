<script setup lang="ts">
import { computed, ref } from 'vue';
import type { Asset } from '../types';
import { proxiedAssetUrl, safeAssetLink } from '../utils/assets';
import { highlightWeiboSegments } from '../utils/search-highlights';
import WeiboContentSegments from './WeiboContentSegments.vue';

const props = defineProps<{ asset: Asset; accountId: string }>();
const coverFailed = ref<boolean>(false);
const kind = computed<string>(() => props.asset.metadata?.kind ?? props.asset.assetType);
const title = computed<string>(
  () =>
    props.asset.metadata?.title ||
    props.asset.metadata?.location?.address ||
    (props.asset.title &&
    !['card', 'location', 'forwarded message', 'red envelope'].includes(props.asset.title) &&
    props.asset.title !== props.asset.url
      ? props.asset.title
      : ''),
);
const text = computed<string | undefined>(() => props.asset.metadata?.text);
const description = computed<string | undefined>(() => props.asset.metadata?.description);
const target = computed<string>(() => safeAssetLink(props.asset.metadata?.targetUrl || props.asset.url));
const location = computed<{ latitude: number; longitude: number; address?: string } | undefined>(
  () => props.asset.metadata?.location,
);
const mapUrl = computed<string>(() =>
  location.value
    ? `https://uri.amap.com/marker?position=${location.value.longitude},${location.value.latitude}&name=${encodeURIComponent(location.value.address || title.value || '位置')}`
    : '',
);
const cover = computed<string>(() => safeAssetLink(props.asset.metadata?.thumbnailUrl, false));
const labelKey = computed<string>(
  () =>
    ({
      card: 'viewer.messageTypeCard',
      sticker: 'viewer.messageTypeEmoticon',
      profile: 'viewer.weiboProfile',
      location: 'viewer.messageTypeLocation',
      red_envelope: 'viewer.messageTypeRedEnvelope',
      forward: 'viewer.messageTypeForward',
      weibo_status: 'viewer.messageTypeWeiboStatus',
      post: 'viewer.messageTypeWeiboStatus',
    })[kind.value] ?? 'viewer.messageTypeAttachment',
);
const icon = computed<'📍' | '🧧' | '☺' | '▣'>(() =>
  kind.value === 'location'
    ? '📍'
    : kind.value === 'red_envelope'
      ? '🧧'
      : kind.value === 'sticker'
        ? '☺'
        : '▣',
);
</script>

<template>
  <section class="rich-asset-card" :class="`rich-${kind}`" :aria-label="$t(labelKey)">
    <div class="rich-card-header">
      <span aria-hidden="true">{{ icon }}</span
      ><span>{{ $t(labelKey) }}</span>
    </div>
    <div v-if="title" class="rich-card-title">{{ title }}</div>
    <img
      v-if="cover && !coverFailed"
      class="rich-card-cover"
      :src="proxiedAssetUrl(accountId, cover)"
      alt=""
      loading="lazy"
      @error="coverFailed = true"
    />
    <div v-if="text && text !== title" class="rich-card-text">
      <WeiboContentSegments
        :segments="highlightWeiboSegments(text, undefined)"
        :account-id="accountId"
        compact-links
      />
    </div>
    <div v-if="description && description !== text && description !== title" class="rich-card-description">
      {{ description }}
    </div>
    <div v-if="location" class="rich-card-coordinates">{{ location.latitude }}, {{ location.longitude }}</div>
    <slot />
    <div v-if="!title && !text && !description && !location && !target" class="rich-card-description">
      {{ $t('viewer.attachmentUnavailable') }}
    </div>
    <div v-if="target || mapUrl" class="rich-card-actions">
      <a v-if="mapUrl" :href="mapUrl" target="_blank" rel="noreferrer noopener"
        >{{ $t('viewer.viewOnMap') }} ↗</a
      >
      <a v-if="target" :href="target" target="_blank" rel="noreferrer noopener"
        >{{
          $t(
            kind === 'profile'
              ? 'viewer.viewProfile'
              : kind === 'red_envelope'
                ? 'viewer.openInWeibo'
                : 'viewer.openOriginal',
          )
        }}
        ↗</a
      >
    </div>
  </section>
</template>

<style scoped>
.rich-asset-card {
  width: 100%;
  max-width: 480px;
  min-width: 0;
  padding: 12px 14px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-surface);
  overflow-wrap: anywhere;
}
.rich-card-header {
  display: flex;
  gap: 8px;
  align-items: center;
  color: var(--color-muted);
  font-size: 11px;
}
.rich-card-title {
  margin-top: 8px;
  color: var(--color-ink);
  font-weight: 600;
  font-size: 13px;
  white-space: pre-wrap;
}
.rich-card-text {
  margin-top: 8px;
  font-size: 13px;
  line-height: 1.8;
  white-space: pre-wrap;
}
.rich-card-description {
  margin-top: 8px;
  color: var(--color-muted);
  font-size: 12px;
  line-height: 1.7;
  white-space: pre-wrap;
}
.rich-card-cover {
  display: block;
  margin-top: 10px;
  width: 100%;
  max-height: 220px;
  object-fit: cover;
  border-radius: 6px;
}
.rich-card-coordinates {
  margin-top: 8px;
  color: var(--color-muted);
  font-size: 11px;
}
.rich-card-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 12px;
  font-size: 12px;
}
.rich-card-actions a {
  color: var(--color-accent);
  text-decoration: none;
}
.rich-card-actions a:hover {
  text-decoration: underline;
}
.rich-red_envelope {
  background: var(--color-accent-soft);
}
.rich-profile .rich-card-cover {
  width: 64px;
  height: 64px;
  border-radius: 50%;
  object-fit: cover;
}
@media (max-width: 480px) {
  .rich-asset-card {
    padding: 10px;
  }
}
</style>
