<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { Asset } from '../types';
import { proxiedAssetUrl, safeAssetLink } from '../utils/assets';
import { highlightWeiboSegments } from '../utils/search-highlights';
import WeiboContentSegments from './WeiboContentSegments.vue';

const props = defineProps<{ asset: Asset; accountId: string }>();
const coverFailed = ref<boolean>(false);
const coverSquareLoaded = ref<boolean>(false);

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
watch(cover, () => {
  coverFailed.value = false;
  coverSquareLoaded.value = false;
});

const targetHost = computed<string>(() => {
  if (!target.value) return '';
  try {
    return new URL(target.value).hostname.replace(/^www\./u, '').toLowerCase();
  } catch {
    return '';
  }
});

function friendlySiteName(url: string): string {
  if (!url) return '';
  try {
    const host: string = new URL(url).hostname.replace(/^www\./u, '').toLowerCase();
    if (host === 'music.163.com' || host.endsWith('.music.163.com')) return '网易云音乐';
    if (host === 'y.qq.com' || host.endsWith('.y.qq.com')) return 'QQ 音乐';
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com') || host === 'b23.tv') return '哔哩哔哩';
    if (host === 'mp.weixin.qq.com') return '微信公众号';
    if (host === 'zhihu.com' || host.endsWith('.zhihu.com')) return '知乎';
    if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') return 'YouTube';
    if (host === 'x.com' || host === 'twitter.com') return 'X';
    if (host === 'github.com' || host.endsWith('.github.com')) return 'GitHub';
    if (host === 'stock.weibo.cn') return '微博股票';
    if (host === 'weibo.com' || host === 'm.weibo.cn' || host === 'weibo.cn') return '微博';
    return host;
  } catch {
    return '';
  }
}

function friendlyTargetPath(url: string): string {
  if (!url) return '';
  try {
    const parsed: URL = new URL(url);
    const host: string = parsed.hostname.replace(/^www\./u, '');
    const path: string = parsed.pathname === '/' ? '' : parsed.pathname;
    const raw: string = `${host}${path}${parsed.search ? '…' : ''}`;
    return raw.length > 56 ? `${raw.slice(0, 55)}…` : raw;
  } catch {
    return url.length > 56 ? `${url.slice(0, 55)}…` : url;
  }
}

const siteName = computed<string>(() => friendlySiteName(target.value));
const targetPathLabel = computed<string>(() => friendlyTargetPath(target.value));

const sparseLinkKind = computed<'music' | 'video' | 'link'>(() => {
  const h: string = targetHost.value;
  if (h.includes('music.163.com') || h.includes('y.qq.com')) return 'music';
  if (h.includes('bilibili.com') || h === 'b23.tv' || h.includes('youtube.com') || h === 'youtu.be') {
    return 'video';
  }
  return 'link';
});

const isCompactSquareCover = computed<boolean>(() => {
  if (!cover.value) return false;
  if (/thumb150\/|\/90x90|card_icon|T002R300x300/iu.test(cover.value)) return true;
  return coverSquareLoaded.value;
});

function onCoverLoad(event: Event): void {
  const img = event.target as HTMLImageElement | null;
  if (!img) return;
  if (
    img.naturalWidth > 0 &&
    (img.naturalWidth <= 200 || img.naturalWidth / (img.naturalHeight || 1) <= 1.25)
  ) {
    coverSquareLoaded.value = true;
  }
}

const isSparseLinkCard = computed<boolean>(
  () =>
    kind.value === 'card' &&
    !title.value &&
    !text.value &&
    !description.value &&
    !cover.value &&
    !location.value &&
    !props.asset.metadata?.images?.length &&
    !props.asset.metadata?.videoUrl &&
    !props.asset.metadata?.videoPageUrl &&
    Boolean(target.value),
);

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

const redEnvelopeTitle = computed<string>(() => title.value || description.value || text.value || '');
const redEnvelopeSubtitle = computed<string>(() => {
  if (description.value && description.value !== redEnvelopeTitle.value) return description.value;
  if (text.value && text.value !== redEnvelopeTitle.value) return text.value;
  return '';
});
</script>

<template>
  <section
    class="rich-asset-card"
    :class="[`rich-${kind}`, { 'rich-card-compact': isSparseLinkCard }]"
    :aria-label="$t(labelKey)"
  >
    <!-- Red envelope -->
    <template v-if="kind === 'red_envelope'">
      <div class="red-envelope-body">
        <div class="red-envelope-emblem" aria-hidden="true">
          <svg viewBox="0 0 40 46" width="38" height="44" fill="none">
            <rect x="2" y="2" width="36" height="42" rx="6" fill="url(#re-body)" />
            <path
              d="M2 8C2 4.686 4.686 2 8 2h24c3.314 0 6 2.686 6 6v9c0 4.5-8.5 8.5-18 8.5S2 21.5 2 17V8Z"
              fill="url(#re-flap)"
            />
            <circle cx="20" cy="24" r="6.5" fill="#fde68a" stroke="#f59e0b" stroke-width="1.2" />
            <rect x="18" y="22" width="4" height="4" rx="0.6" stroke="#b45309" stroke-width="1.2" />
            <defs>
              <linearGradient id="re-body" x1="2" y1="2" x2="38" y2="44" gradientUnits="userSpaceOnUse">
                <stop stop-color="#f05242" />
                <stop offset="1" stop-color="#b91c1c" />
              </linearGradient>
              <linearGradient id="re-flap" x1="20" y1="2" x2="20" y2="25" gradientUnits="userSpaceOnUse">
                <stop stop-color="#fb7160" />
                <stop offset="1" stop-color="#dc2626" />
              </linearGradient>
            </defs>
          </svg>
        </div>
        <div class="red-envelope-copy">
          <div class="red-envelope-title">
            {{ redEnvelopeTitle || $t(labelKey) }}
          </div>
          <div v-if="redEnvelopeSubtitle" class="red-envelope-subtitle">
            {{ redEnvelopeSubtitle }}
          </div>
        </div>
      </div>
      <div class="red-envelope-footer">
        <span class="red-envelope-tag">{{ $t(labelKey) }}</span>
        <a v-if="target" :href="target" target="_blank" rel="noreferrer noopener"
          >{{ $t('viewer.openInWeibo') }} ↗</a
        >
      </div>
    </template>

    <!-- User profile card -->
    <template v-else-if="kind === 'profile'">
      <div class="profile-body">
        <img
          v-if="cover && !coverFailed"
          class="rich-card-cover profile-avatar"
          :src="proxiedAssetUrl(accountId, cover)"
          alt=""
          loading="lazy"
          @error="coverFailed = true"
        />
        <div v-else class="profile-avatar-fallback" aria-hidden="true">
          {{ (title || siteName || '@').slice(0, 1) }}
        </div>
        <div class="profile-copy">
          <div v-if="title" class="rich-card-title profile-name">{{ title }}</div>
          <div v-if="description && description !== title" class="rich-card-description profile-bio">
            {{ description }}
          </div>
        </div>
      </div>
      <div class="rich-card-footer">
        <span class="footer-tag">{{ $t(labelKey) }}</span>
        <a v-if="target" :href="target" target="_blank" rel="noreferrer noopener"
          >{{ $t('viewer.viewProfile') }} ↗</a
        >
      </div>
    </template>

    <!-- Location card -->
    <template v-else-if="kind === 'location'">
      <div class="location-body">
        <div class="location-pin-badge" aria-hidden="true">
          <svg
            viewBox="0 0 24 24"
            width="20"
            height="20"
            fill="none"
            stroke="currentColor"
            stroke-width="1.9"
          >
            <path d="M12 21s-6.5-5.7-6.5-11a6.5 6.5 0 1 1 13 0c0 5.3-6.5 11-6.5 11Z" />
            <circle cx="12" cy="10" r="2.4" />
          </svg>
        </div>
        <div class="location-copy">
          <div v-if="title || description" class="rich-card-title location-address">
            {{ title || description }}
          </div>
          <div v-if="description && title && description !== title" class="rich-card-description">
            {{ description }}
          </div>
          <div v-if="location" class="rich-card-coordinates">
            {{ location.latitude.toFixed(6) }}, {{ location.longitude.toFixed(6) }}
          </div>
        </div>
      </div>
      <div v-if="mapUrl || target" class="rich-card-footer">
        <span class="footer-tag">{{ $t(labelKey) }}</span>
        <div class="footer-links">
          <a v-if="mapUrl" :href="mapUrl" target="_blank" rel="noreferrer noopener"
            >{{ $t('viewer.viewOnMap') }} ↗</a
          >
          <a v-if="target" :href="target" target="_blank" rel="noreferrer noopener"
            >{{ $t('viewer.openOriginal') }} ↗</a
          >
        </div>
      </div>
    </template>

    <!-- Sticker card -->
    <template v-else-if="kind === 'sticker'">
      <div class="sticker-body">
        <div class="sticker-header">
          <span aria-hidden="true">☺</span>
          <span>{{ title || $t(labelKey) }}</span>
        </div>
        <slot />
        <div
          v-if="!title && !text && !description && !target && !$slots.default"
          class="rich-card-description"
        >
          {{ $t('viewer.attachmentUnavailable') }}
        </div>
      </div>
    </template>

    <!-- Sparse link-only card (e.g. audio/webpage share without metadata) -->
    <template v-else-if="isSparseLinkCard">
      <div class="sparse-link-row">
        <div class="sparse-link-badge" :class="`badge-${sparseLinkKind}`" aria-hidden="true">
          <svg
            v-if="sparseLinkKind === 'music'"
            viewBox="0 0 20 20"
            width="17"
            height="17"
            fill="none"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M8 14.5a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z" />
            <path d="M16 13a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z" />
            <path d="M8 14.5V5.5l8-1.5v9" />
          </svg>
          <svg
            v-else-if="sparseLinkKind === 'video'"
            viewBox="0 0 20 20"
            width="17"
            height="17"
            fill="none"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <rect x="2.5" y="4" width="15" height="12" rx="2.5" />
            <path d="M8.5 7.5 13 10l-4.5 2.5V7.5Z" fill="currentColor" stroke="none" />
          </svg>
          <svg
            v-else
            viewBox="0 0 20 20"
            width="17"
            height="17"
            fill="none"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M8.5 11.5 11.5 8.5" />
            <path d="M7 13a3.2 3.2 0 0 1 0-4.5l1.8-1.8a3.2 3.2 0 0 1 4.5 4.5l-.9.9" />
            <path d="M13 7a3.2 3.2 0 0 1 0 4.5l-1.8 1.8a3.2 3.2 0 0 1-4.5-4.5l.9-.9" />
          </svg>
        </div>
        <div class="sparse-link-copy">
          <div class="sparse-link-site">{{ siteName || $t(labelKey) }}</div>
          <div class="sparse-link-url" :title="target">{{ targetPathLabel }}</div>
        </div>
        <a class="sparse-link-action" :href="target" target="_blank" rel="noreferrer noopener"
          >{{ $t('viewer.openOriginal') }} ↗</a
        >
      </div>
    </template>

    <!-- Standard rich card / forward / weibo_status / fallback -->
    <template v-else>
      <div class="rich-card-body">
        <div class="rich-card-header">
          <svg
            class="header-icon"
            viewBox="0 0 16 16"
            width="13"
            height="13"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            aria-hidden="true"
          >
            <rect x="2.2" y="2.5" width="11.6" height="11" rx="2.2" />
            <path d="M5 6h6M5 9h4" stroke-linecap="round" />
          </svg>
          <span>{{ $t(labelKey) }}</span>
          <span v-if="siteName" class="header-domain">· {{ siteName }}</span>
        </div>

        <div v-if="cover && !coverFailed && isCompactSquareCover" class="rich-card-split">
          <div class="rich-card-split-copy">
            <div v-if="title" class="rich-card-title">{{ title }}</div>
            <div v-if="text && text !== title" class="rich-card-text">
              <WeiboContentSegments
                :segments="highlightWeiboSegments(text, undefined)"
                :account-id="accountId"
                compact-links
              />
            </div>
            <div
              v-if="description && description !== text && description !== title"
              class="rich-card-description"
            >
              {{ description }}
            </div>
          </div>
          <img
            class="rich-card-cover is-square"
            :src="proxiedAssetUrl(accountId, cover)"
            alt=""
            loading="lazy"
            @error="coverFailed = true"
          />
        </div>

        <template v-else>
          <div v-if="title" class="rich-card-title">{{ title }}</div>
          <img
            v-if="cover && !coverFailed"
            class="rich-card-cover"
            :src="proxiedAssetUrl(accountId, cover)"
            alt=""
            loading="lazy"
            @load="onCoverLoad"
            @error="coverFailed = true"
          />
          <div v-if="text && text !== title" class="rich-card-text">
            <WeiboContentSegments
              :segments="highlightWeiboSegments(text, undefined)"
              :account-id="accountId"
              compact-links
            />
          </div>
          <div
            v-if="description && description !== text && description !== title"
            class="rich-card-description"
          >
            {{ description }}
          </div>
        </template>

        <slot />

        <div v-if="!title && !text && !description && !location && !target" class="rich-card-description">
          {{ $t('viewer.attachmentUnavailable') }}
        </div>
      </div>

      <div v-if="target || mapUrl" class="rich-card-footer">
        <span class="footer-tag">{{ siteName || $t(labelKey) }}</span>
        <div class="footer-links">
          <a v-if="mapUrl" :href="mapUrl" target="_blank" rel="noreferrer noopener"
            >{{ $t('viewer.viewOnMap') }} ↗</a
          >
          <a v-if="target" :href="target" target="_blank" rel="noreferrer noopener"
            >{{ $t('viewer.openOriginal') }} ↗</a
          >
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.rich-asset-card {
  width: 100%;
  max-width: 480px;
  min-width: 0;
  border: 1px solid var(--color-line);
  border-radius: 11px;
  background: var(--color-surface);
  box-shadow: var(--shadow-card);
  overflow: hidden;
  overflow-wrap: anywhere;
}

.rich-card-body {
  padding: 12px 14px;
}

.rich-card-header {
  display: flex;
  gap: 6px;
  align-items: center;
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 500;
}

.header-icon {
  flex-shrink: 0;
  opacity: 0.8;
}

.header-domain {
  color: var(--color-muted);
  opacity: 0.85;
}

.rich-card-title {
  margin-top: 7px;
  color: var(--color-ink);
  font-weight: 600;
  font-size: 13.5px;
  line-height: 1.4;
  white-space: pre-wrap;
}

.rich-card-text {
  margin-top: 7px;
  font-size: 13px;
  line-height: 1.75;
  white-space: pre-wrap;
}

.rich-card-description {
  margin-top: 6px;
  color: var(--color-muted);
  font-size: 12px;
  line-height: 1.65;
  white-space: pre-wrap;
}

.rich-card-cover {
  display: block;
  margin-top: 10px;
  width: 100%;
  max-height: 210px;
  object-fit: cover;
  border-radius: 7px;
}

.rich-card-split {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-top: 6px;
}

.rich-card-split-copy {
  min-width: 0;
  flex: 1;
}

.rich-card-split-copy .rich-card-title:first-child {
  margin-top: 0;
}

.rich-card-cover.is-square {
  width: 72px;
  height: 72px;
  margin-top: 0;
  flex-shrink: 0;
  border-radius: 8px;
  border: 1px solid var(--color-line);
}

.rich-card-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 7px 14px;
  background: var(--color-wash);
  border-top: 1px solid var(--color-line);
  font-size: 11.5px;
}

.footer-tag {
  color: var(--color-muted);
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.footer-links {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  flex-shrink: 0;
}

.rich-card-footer a {
  color: var(--color-accent);
  font-weight: 600;
  text-decoration: none;
  white-space: nowrap;
}

.rich-card-footer a:hover {
  text-decoration: underline;
}

/* Profile card */
.rich-profile {
  max-width: 400px;
}

.profile-body {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
}

.profile-avatar {
  width: 48px;
  height: 48px;
  margin-top: 0;
  border-radius: 50%;
  object-fit: cover;
  flex-shrink: 0;
  border: 1px solid var(--color-line);
}

.profile-avatar-fallback {
  display: grid;
  place-items: center;
  width: 48px;
  height: 48px;
  border-radius: 50%;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-size: 18px;
  font-weight: 700;
  flex-shrink: 0;
}

.profile-copy {
  min-width: 0;
  flex: 1;
}

.profile-name {
  margin-top: 0;
  font-size: 14px;
}

.profile-bio {
  margin-top: 3px;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* Location card */
.rich-location {
  max-width: 400px;
}

.location-body {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 12px 14px;
}

.location-pin-badge {
  display: grid;
  place-items: center;
  width: 38px;
  height: 38px;
  border-radius: 10px;
  background: var(--color-ok-soft);
  color: var(--color-ok);
  flex-shrink: 0;
}

.location-copy {
  min-width: 0;
  flex: 1;
}

.location-address {
  margin-top: 0;
}

.rich-card-coordinates {
  display: inline-block;
  margin-top: 6px;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--color-wash);
  border: 1px solid var(--color-line);
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10.5px;
}

/* Sticker card */
.rich-sticker {
  width: fit-content;
  max-width: 240px;
}

.sticker-body {
  padding: 8px 10px;
}

.sticker-header {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 500;
}

/* Sparse link-only card */
.rich-card-compact {
  max-width: 440px;
}

.sparse-link-row {
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 10px 13px;
}

.sparse-link-badge {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: 9px;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  flex-shrink: 0;
}

.sparse-link-badge.badge-music {
  background: color-mix(in srgb, #e11d48 13%, transparent);
  color: #e11d48;
}

.sparse-link-badge.badge-video {
  background: color-mix(in srgb, #0284c7 13%, transparent);
  color: #0284c7;
}

.sparse-link-copy {
  min-width: 0;
  flex: 1;
  display: grid;
  gap: 2px;
}

.sparse-link-site {
  color: var(--color-ink);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sparse-link-url {
  color: var(--color-muted);
  font-size: 11px;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sparse-link-action {
  flex-shrink: 0;
  padding: 5px 10px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-wash);
  color: var(--color-accent);
  font-size: 11.5px;
  font-weight: 600;
  text-decoration: none;
  white-space: nowrap;
  transition:
    border-color 120ms ease,
    background-color 120ms ease;
}

.sparse-link-action:hover {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
}

/* Red envelope card */
.rich-red_envelope {
  max-width: 310px;
  border-color: color-mix(in srgb, #dc2626 30%, var(--color-line));
}

.red-envelope-body {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 13px 15px;
  background: linear-gradient(135deg, #e8553a 0%, #d4382c 100%);
  color: #fff8eb;
}

:global(:root[data-theme='dark']) .red-envelope-body {
  background: linear-gradient(135deg, #b91c1c 0%, #991b1b 100%);
}

.red-envelope-emblem {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  filter: drop-shadow(0 2px 4px rgb(0 0 0 / 18%));
}

.red-envelope-copy {
  min-width: 0;
  display: grid;
  gap: 3px;
}

.red-envelope-title {
  color: #ffffff;
  font-size: 14.5px;
  font-weight: 700;
  line-height: 1.35;
  overflow-wrap: anywhere;
}

.red-envelope-subtitle {
  color: rgb(255 245 228 / 90%);
  font-size: 12px;
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.red-envelope-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 7px 14px;
  background: var(--color-surface);
  border-top: 1px solid var(--color-line);
  font-size: 11.5px;
}

.red-envelope-tag {
  color: var(--color-muted);
  font-weight: 500;
}

.red-envelope-footer a {
  color: var(--color-accent);
  font-weight: 600;
  text-decoration: none;
  white-space: nowrap;
}

.red-envelope-footer a:hover {
  text-decoration: underline;
}

@media (max-width: 480px) {
  .rich-card-body,
  .profile-body,
  .location-body {
    padding: 10px 12px;
  }

  .sparse-link-row {
    padding: 9px 11px;
    gap: 9px;
  }

  .rich-card-footer,
  .red-envelope-footer {
    padding: 7px 12px;
  }
}
</style>
