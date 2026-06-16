<script setup lang="ts">
import { computed, ref } from 'vue';
import { resolvedAssetUrl, proxiedAssetUrl, fidDirectUrl } from '../utils/assets';
import { useLightbox } from '../composables/useLightbox';
import type { Asset, Message } from '../types';

const props = defineProps<{ message: Message; assets: Asset[] }>();

// Assets whose image failed to load (e.g. an expired Weibo fid → proxy 404).
// Show a placeholder instead of a broken-image icon.
const failedKeys = ref<Set<string>>(new Set());
function onImageError(key: string): void {
  if (failedKeys.value.has(key)) return;
  failedKeys.value = new Set(failedKeys.value).add(key);
}

const IMAGE_EXT = /\.(gif|png|jpe?g|webp)(?:[?#].*)?$/i;
const FILE_EXT = /\.(pdf|doc|docx|xls|xlsx|ppt|pptx|zip|rar|7z|txt|csv|mp4|mov|avi|mkv|webm|flv|m4v|mp3|aac|wav|m4a)$/i;

function isImageUrl(url: string): boolean {
  if (IMAGE_EXT.test(url)) return true;
  try {
    const { hostname } = new URL(url);
    // Known image-only CDN hostnames — all URLs from these are images
    if (hostname.endsWith('.sinaimg.cn')) return true;
    if (hostname.endsWith('.hdslb.com')) return true;
  } catch { /* ignore malformed URLs */ }
  return false;
}

function fidFilename(asset: Asset): string {
  return asset.title || props.message.content || asset.assetKey;
}

function fidIsFile(asset: Asset): boolean {
  const name = fidFilename(asset);
  if (FILE_EXT.test(name)) return true;
  if ((props.message.mediaType === 5 || props.message.mediaType === 10) && !IMAGE_EXT.test(name)) return true;
  return false;
}

function fileExt(filename: string): string {
  const m = filename.match(/\.([a-zA-Z0-9]+)$/);
  return m ? m[1].toUpperCase() : 'FILE';
}

function fidDownloadUrl(asset: Asset): string {
  const base = proxiedAssetUrl(
    props.message.accountId,
    `https://upload.api.weibo.com/2/mss/msget?fid=${encodeURIComponent(asset.assetKey)}&source=209678993`,
  );
  return `${base}&filename=${encodeURIComponent(fidFilename(asset))}`;
}

function friendlyUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/\/$/, '');
    return parsed.hostname.replace(/^www\./, '') + (path || '');
  } catch {
    return url;
  }
}

interface ProcessedItem {
  asset: Asset;
  displayUrl: string;
  isImage: boolean;
  key: string;
}

const { openLightbox } = useLightbox();

const processed = computed((): ProcessedItem[] => {
  const seen = new Set<string>();
  const result: ProcessedItem[] = [];

  for (const asset of props.assets) {
    if (!asset.url && asset.assetType !== 'fid') continue;
    if (asset.assetType === 'content_url') continue;
    if (asset.assetType === 'weibo_status' && !asset.title) continue;

    let displayUrl = resolvedAssetUrl(asset, props.message);
    // fid images always use the direct msget endpoint (original file) rather
    // than the stored asset.url, which may be a lower-resolution thumbnail
    // cached by refetchMissingFidMeta.
    if (asset.assetType === 'fid' && !fidIsFile(asset)) {
      displayUrl = fidDirectUrl(props.message.accountId, asset.assetKey);
    }
    const rawKey = asset.assetType === 'fid' ? asset.assetKey : (displayUrl || asset.assetKey);
    const dedupeKey = `${asset.assetType}:${rawKey}:${asset.title ?? ''}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const isImage =
      asset.assetType === 'image' ||
      (asset.assetType === 'fid' && !fidIsFile(asset)) ||
      (asset.assetType !== 'fid' && isImageUrl(asset.url ?? ''));

    result.push({ asset, displayUrl, isImage, key: dedupeKey });
  }
  return result;
});

const fileItems = computed(() =>
  processed.value.filter((i) => i.asset.assetType === 'fid' && fidIsFile(i.asset)),
);

const urlItems = computed(() =>
  processed.value.filter(
    (i) => i.asset.assetType === 'url' || i.asset.assetType === 'scheme',
  ),
);

const linkCard = computed(() => {
  const imgs = urlItems.value.filter((i) => i.isImage);
  const links = urlItems.value.filter((i) => !i.isImage);
  if (imgs.length === 1 && links.length >= 1) {
    return { thumbnail: imgs[0], primaryLink: links[0], extraLinks: links.slice(1) };
  }
  return null;
});

const standaloneItems = computed(() => {
  const excludeKeys = new Set<string>([
    ...fileItems.value.map((i) => i.key),
    ...(linkCard.value
      ? [
          linkCard.value.thumbnail.key,
          linkCard.value.primaryLink.key,
          ...linkCard.value.extraLinks.map((l) => l.key),
        ]
      : []),
  ]);
  return processed.value.filter((i) => !excludeKeys.has(i.key));
});
</script>

<template>
  <div v-if="fileItems.length || linkCard || standaloneItems.length" class="assets">
    <a
      v-for="item in fileItems"
      :key="item.key"
      class="asset file-card"
      :href="fidDownloadUrl(item.asset)"
      :download="fidFilename(item.asset)"
      rel="noreferrer"
    >
      <span class="file-ext">{{ fileExt(fidFilename(item.asset)) }}</span>
      <span class="file-name">{{ fidFilename(item.asset) }}</span>
    </a>

    <a
      v-if="linkCard"
      class="asset link-card"
      :href="linkCard.primaryLink.displayUrl"
      target="_blank"
      rel="noreferrer"
    >
      <img
        class="link-thumbnail"
        loading="lazy"
        :src="linkCard.thumbnail.displayUrl"
        alt=""
      />
      <div class="link-info">
        <template v-if="linkCard.primaryLink.asset.title">
          <span class="link-title">{{ linkCard.primaryLink.asset.title }}</span>
          <span class="link-url">{{ friendlyUrl(linkCard.primaryLink.displayUrl) }}</span>
        </template>
        <span v-else class="link-url link-url-only">{{ friendlyUrl(linkCard.primaryLink.displayUrl) }}</span>
      </div>
    </a>

    <template v-for="item in standaloneItems" :key="item.key">
      <span
        v-if="item.isImage"
        class="asset asset-image-wrap"
        role="button"
        tabindex="0"
        :aria-label="item.asset.title ?? item.asset.assetKey"
        :aria-disabled="failedKeys.has(item.key)"
        @click="!failedKeys.has(item.key) && openLightbox(item.displayUrl)"
        @keydown.enter.prevent="!failedKeys.has(item.key) && openLightbox(item.displayUrl)"
        @keydown.space.prevent="!failedKeys.has(item.key) && openLightbox(item.displayUrl)"
      >
        <span v-if="failedKeys.has(item.key)" class="asset-missing">图片已过期或不可用</span>
        <img
          v-else
          class="asset-image"
          loading="lazy"
          :src="item.displayUrl"
          :alt="item.asset.title ?? item.asset.assetKey"
          @error="onImageError(item.key)"
        />
      </span>
      <a
        v-else
        class="asset"
        :href="item.displayUrl"
        target="_blank"
        rel="noreferrer"
      >{{ item.asset.title ?? item.asset.url }}</a>
    </template>
  </div>
</template>

<style scoped>
.assets {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}

.asset {
  display: block;
  width: fit-content;
  max-width: 100%;
  color: var(--color-accent);
  overflow-wrap: anywhere;
  font-size: 13px;
}

.asset-image {
  display: block;
  max-width: min(400px, 100%);
  max-height: 280px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  object-fit: contain;
  transition: border-color 140ms ease;
}

.asset-image:hover {
  border-color: #b8c8b7;
}

.asset-missing {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 120px;
  height: 90px;
  padding: 0 16px;
  border: 1px dashed var(--color-line);
  border-radius: 8px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-size: 12px;
}

/* File download card */
.file-card {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 9px 13px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-accent-soft);
  color: inherit;
  text-decoration: none;
  max-width: 320px;
  transition: border-color 140ms ease;
}

.file-card:hover {
  border-color: #b8c8b7;
}

.file-ext {
  background: var(--color-accent);
  color: #fff;
  font-size: 10px;
  font-weight: 700;
  padding: 2px 5px;
  border-radius: 3px;
  letter-spacing: 0.03em;
  flex-shrink: 0;
}

.file-name {
  font-size: 13px;
  color: var(--color-text, #1a2218);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Link preview card */
.link-card {
  display: flex;
  align-items: stretch;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  overflow: hidden;
  max-width: 320px;
  text-decoration: none;
  color: inherit;
  transition: border-color 140ms ease;
}

.link-card:hover {
  border-color: #b8c8b7;
}

.link-thumbnail {
  width: 90px;
  height: 68px;
  object-fit: cover;
  flex-shrink: 0;
  display: block;
}

.link-info {
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 3px;
  min-width: 0;
}

.link-title {
  font-size: 13px;
  color: var(--color-text, #1a2218);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  line-height: 1.4;
}

.link-url {
  font-size: 11px;
  color: var(--color-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.link-url-only {
  font-size: 12px;
  color: var(--color-accent);
}

/* Clickable image wrapper */
.asset-image-wrap {
  cursor: zoom-in;
}
</style>
