<script setup lang="ts">
import { computed, ref, type Ref } from 'vue';
import {
  resolvedAssetUrl,
  proxiedAssetUrl,
  fidDirectUrl,
  isAmrAsset,
  safeAssetLink,
  retryImageUrl,
  canonicalMediaUrl,
  isHevcVideoUrl,
  mediaUrlExpires,
} from '../utils/assets';
import { useLightbox } from '../composables/useLightbox';
import {
  WEIBO_AUDIO_FID_MARKER,
  WEIBO_MEDIA_CATEGORIES,
  type Asset,
  type Message,
  type WeiboMessageCategory,
} from '../types';
import { formatBytes } from '../utils/format';
import { presentMessageAssets } from '../utils/asset-presentation';
import WeiboShareCard from './WeiboShareCard.vue';
import RichAssetCard from './RichAssetCard.vue';
import { imageShape, type ImageShape } from '../utils/image-shape';
import { resolveVideo, type ResolvedVideo } from '../api/assets';
import type { WeiboShare } from '../utils/weibo-share';

const props = defineProps<{
  message: Message;
  assets: Asset[];
  presentation?: ReturnType<typeof presentMessageAssets>;
}>();
const presentation = computed<ReturnType<typeof presentMessageAssets>>(
  () => props.presentation ?? presentMessageAssets({ content: props.message.content, assets: props.assets }),
);
const shares = computed<WeiboShare[]>(
  () => presentation.value.shares ?? (presentation.value.share ? [presentation.value.share] : []),
);

// Assets whose image failed to load (e.g. an expired Weibo fid → proxy 404).
// Show a placeholder instead of a broken-image icon.
const failedKeys = ref<Set<string>>(new Set());
const reloadingKeys = ref<Set<string>>(new Set());
const imageRetryTokens: Ref<Map<string, number>> = ref(new Map<string, number>());
let lastRetryToken: number = 0;
const imageShapes: Ref<Map<string, ImageShape>> = ref(new Map<string, ImageShape>());
function finishImageReload(key: string): void {
  if (!reloadingKeys.value.has(key)) return;
  const next: Set<string> = new Set(reloadingKeys.value);
  next.delete(key);
  reloadingKeys.value = next;
}
function onImageLoad(key: string, event: Event): void {
  if (!(event.target instanceof HTMLImageElement)) return;
  if (failedKeys.value.has(key)) {
    const next: Set<string> = new Set(failedKeys.value);
    next.delete(key);
    failedKeys.value = next;
  }
  finishImageReload(key);
  imageShapes.value = new Map(imageShapes.value).set(
    key,
    imageShape(event.target.naturalWidth, event.target.naturalHeight),
  );
}
function onImageError(key: string): void {
  finishImageReload(key);
  failedKeys.value = new Set(failedKeys.value).add(key);
}

function imageSource(item: ProcessedItem): string {
  const token: number | undefined = imageRetryTokens.value.get(item.key);
  return token ? retryImageUrl(item.displayUrl, token) : item.displayUrl;
}

function reloadImage(item: ProcessedItem): void {
  if (!item.displayUrl || reloadingKeys.value.has(item.key)) return;
  lastRetryToken = Math.max(Date.now(), lastRetryToken + 1);
  imageRetryTokens.value = new Map(imageRetryTokens.value).set(item.key, lastRetryToken);
  const shapes: Map<string, ImageShape> = new Map(imageShapes.value);
  shapes.delete(item.key);
  imageShapes.value = shapes;
  reloadingKeys.value = new Set(reloadingKeys.value).add(item.key);
}

const failedVideoKeys = ref<Set<string>>(new Set());
const failedAudioKeys = ref<Set<string>>(new Set());
const activatedVideos = ref<Set<string>>(new Set());
const resolvingVideos = ref<Set<string>>(new Set());
const videoResolveErrors = ref<Set<string>>(new Set());
const resolvedVideos: Ref<Map<string, ResolvedVideo>> = ref(new Map<string, ResolvedVideo>());

function onVideoError(key: string): void {
  if (failedVideoKeys.value.has(key)) return;
  failedVideoKeys.value = new Set(failedVideoKeys.value).add(key);
}

function onVideoCanPlay(key: string): void {
  if (!failedVideoKeys.value.has(key)) return;
  const next: Set<string> = new Set(failedVideoKeys.value);
  next.delete(key);
  failedVideoKeys.value = next;
}

async function activateVideo(item: ProcessedItem): Promise<void> {
  const key: string = item.key;
  if (activatedVideos.value.has(key) || resolvingVideos.value.has(key)) return;
  if (!item.displayUrl && item.asset.metadata?.videoPageUrl) {
    resolvingVideos.value = new Set(resolvingVideos.value).add(key);
    const errors: Set<string> = new Set(videoResolveErrors.value);
    errors.delete(key);
    videoResolveErrors.value = errors;
    try {
      const result: ResolvedVideo = await resolveVideo(
        props.message.accountId,
        item.asset.metadata.videoPageUrl,
      );
      if (!safeAssetLink(result.videoUrl, false)) throw new Error('No playable video');
      resolvedVideos.value = new Map(resolvedVideos.value).set(key, result);
    } catch {
      videoResolveErrors.value = new Set(videoResolveErrors.value).add(key);
      return;
    } finally {
      const pending: Set<string> = new Set(resolvingVideos.value);
      pending.delete(key);
      resolvingVideos.value = pending;
    }
  }
  activatedVideos.value = new Set(activatedVideos.value).add(key);
}

function videoSource(item: ProcessedItem): string {
  const resolved: ReturnType<typeof resolvedVideos.value.get> = resolvedVideos.value.get(item.key);
  return resolved
    ? resolvedAssetUrl({ assetType: 'video', url: resolved.videoUrl }, props.message)
    : item.displayUrl;
}

function videoTitle(item: ProcessedItem): string | undefined {
  return (
    resolvedVideos.value.get(item.key)?.title || item.asset.metadata?.title || item.asset.title || undefined
  );
}

const IMAGE_EXT: RegExp = /\.(gif|png|jpe?g|webp)(?:[?#].*)?$/i;
const VIDEO_EXT: RegExp = /\.(mp4|mov|avi|mkv|webm|flv|m4v)(?:[?#].*)?$/i;
const AUDIO_EXT: RegExp = /\.(mp3|aac|wav|m4a|ogg|oga|opus|amr|3gp)(?:[?#].*)?$/i;
const FILE_EXT: RegExp = /\.(pdf|doc|docx|xls|xlsx|ppt|pptx|zip|rar|7z|txt|csv)(?:[?#].*)?$/i;

function isImageUrl(url: string): boolean {
  if (IMAGE_EXT.test(url)) return true;
  try {
    const { hostname }: URL = new URL(url);
    // Known image-only CDN hostnames — all URLs from these are images
    if (hostname.endsWith('.sinaimg.cn')) return true;
    if (hostname.endsWith('.hdslb.com')) return true;
  } catch {
    /* ignore malformed URLs */
  }
  return false;
}

function fidFilename(asset: Asset): string {
  if (asset.title === WEIBO_AUDIO_FID_MARKER) return asset.assetKey;
  return asset.metadata?.title || asset.title || props.message.content || asset.assetKey;
}

function fidCategory(asset: Asset): 'image' | 'video' | 'audio' | 'file' | undefined {
  // Filename metadata describes this attachment; envelope hints describe the
  // whole message and can be wrong for mixed uploads.
  const name: string = fidFilename(asset);
  if (IMAGE_EXT.test(name)) return 'image';
  if (VIDEO_EXT.test(name)) return 'video';
  if (AUDIO_EXT.test(name)) return 'audio';
  if (FILE_EXT.test(name)) return 'file';
  if (asset.title === WEIBO_AUDIO_FID_MARKER) return 'audio';
  const hint: WeiboMessageCategory | undefined =
    props.message.mediaType == null ? undefined : WEIBO_MEDIA_CATEGORIES[props.message.mediaType];
  return hint === 'image' || hint === 'video' || hint === 'audio' || hint === 'file' ? hint : undefined;
}

function fidIsVideo(asset: Asset): boolean {
  return fidCategory(asset) === 'video';
}

function fidIsAudio(asset: Asset): boolean {
  return asset.assetType === 'audio' || fidCategory(asset) === 'audio';
}

function fidIsFile(asset: Asset): boolean {
  return fidCategory(asset) === 'file';
}

function fidIsUnknown(asset: Asset): boolean {
  if (asset.assetType !== 'fid' || fidIsFile(asset) || fidIsVideo(asset) || fidIsAudio(asset)) return false;
  const name: string = fidFilename(asset);
  if (IMAGE_EXT.test(name)) return false;
  const category: WeiboMessageCategory | undefined =
    props.message.mediaType == null ? undefined : WEIBO_MEDIA_CATEGORIES[props.message.mediaType];
  // A fid with no extension and no known image category is not safe to send to
  // an <img>; leave it to the message-level unknown-type fallback instead.
  return category == null || category === 'text';
}

function fileExt(filename: string): string {
  const m: RegExpMatchArray | null = filename.match(/\.([a-zA-Z0-9]+)$/);
  return m ? m[1].toUpperCase() : 'FILE';
}

function fidDownloadUrl(asset: Asset): string {
  const filename: string = fidFilename(asset);
  return fidDirectUrl(props.message.accountId, asset.assetKey, filename ? { filename } : {});
}

function fidOpenUrl(asset: Asset): string {
  return fidDirectUrl(props.message.accountId, asset.assetKey);
}

function amrPlaybackUrl(item: Pick<ProcessedItem, 'asset' | 'displayUrl'>): string {
  const filename: string = fidFilename(item.asset);
  if (item.asset.assetType === 'fid') {
    return fidDirectUrl(props.message.accountId, item.asset.assetKey, {
      filename,
      transcode: 'mp3',
    });
  }
  return proxiedAssetUrl(props.message.accountId, item.asset.url ?? item.displayUrl, {
    filename,
    transcode: 'mp3',
  });
}

function assetOpenUrl(item: ProcessedItem): string {
  if (item.asset.assetType === 'video' && item.asset.metadata?.videoPageUrl)
    return item.asset.metadata.videoPageUrl;
  if (item.asset.assetType === 'fid') return fidOpenUrl(item.asset);
  return item.displayUrl;
}

function assetDownloadUrl(item: ProcessedItem): string {
  if (item.asset.assetType === 'video') return videoSource(item);
  if (item.asset.assetType === 'fid') return fidDownloadUrl(item.asset);
  return item.displayUrl;
}

function friendlyUrl(url: string): string {
  try {
    const parsed: URL = new URL(url);
    const path: string = parsed.pathname.replace(/\/$/, '');
    return parsed.hostname.replace(/^www\./, '') + (path || '');
  } catch {
    return url;
  }
}

interface ProcessedItem {
  asset: Asset;
  displayUrl: string;
  playbackUrl: string;
  isImage: boolean;
  key: string;
}

function metadataMedia(asset: Asset): Asset[] {
  return [
    ...(asset.metadata?.images ?? [])
      .filter((url) => url !== asset.metadata?.thumbnailUrl)
      .map((url) => ({ ...asset, assetType: 'image', assetKey: url, url, title: null, metadata: undefined })),
    ...(asset.metadata?.videoUrl || asset.metadata?.videoPageUrl
      ? [
          {
            ...asset,
            assetType: 'video',
            assetKey: asset.metadata.videoUrl || asset.metadata.videoPageUrl!,
            url: asset.metadata.videoUrl ?? null,
            title: null,
            metadata: {
              thumbnailUrl: asset.metadata.thumbnailUrl,
              videoPageUrl: asset.metadata.videoPageUrl,
            },
          },
        ]
      : []),
  ];
}

function durationLabel(asset: Asset, duration = asset.metadata?.durationSeconds): string {
  const seconds: number = Math.floor(duration ?? 0);
  return seconds ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : '';
}

function sizeLabel(asset: Asset): string {
  return formatBytes(asset.metadata?.sizeBytes);
}

function isSpecial(item: ProcessedItem): boolean {
  return (
    Boolean(item.asset.metadata?.kind) ||
    ['card', 'location', 'red_envelope', 'forward', 'sticker', 'weibo_status'].includes(
      item.asset.assetType,
    ) ||
    (!item.displayUrl && !item.isImage)
  );
}

const { openLightbox }: ReturnType<typeof useLightbox> = useLightbox();

function preferMediaItem(cand: ProcessedItem, prev: ProcessedItem): boolean {
  if (cand.asset.assetType === 'video') {
    const candHevc: boolean = isHevcVideoUrl(cand.asset.url);
    const prevHevc: boolean = isHevcVideoUrl(prev.asset.url);
    if (!candHevc && prevHevc) return true;
    if (candHevc && !prevHevc) return false;
  }
  const candExp: number = mediaUrlExpires(cand.asset.url);
  const prevExp: number = mediaUrlExpires(prev.asset.url);
  if (candExp !== prevExp) return candExp > prevExp;
  return true;
}

function mergeMediaItem(winner: ProcessedItem, loser: ProcessedItem): ProcessedItem {
  const title: string | null = winner.asset.title || loser.asset.title;
  const wMeta = winner.asset.metadata;
  const lMeta = loser.asset.metadata;
  if (!lMeta && title === winner.asset.title) return winner;
  const mergedMeta = wMeta || lMeta
    ? {
        ...(lMeta ?? {}),
        ...(wMeta ?? {}),
        thumbnailUrl: wMeta?.thumbnailUrl || lMeta?.thumbnailUrl,
        videoPageUrl: wMeta?.videoPageUrl || lMeta?.videoPageUrl,
        durationSeconds: wMeta?.durationSeconds ?? lMeta?.durationSeconds,
        sizeBytes: wMeta?.sizeBytes ?? lMeta?.sizeBytes,
      }
    : undefined;
  return {
    ...winner,
    asset: {
      ...winner.asset,
      title,
      ...(mergedMeta ? { metadata: mergedMeta } : {}),
    },
  };
}

const processed = computed<ProcessedItem[]>((): ProcessedItem[] => {
  const seenIndex = new Map<string, number>();
  const result: ProcessedItem[] = [];

  for (const asset of presentation.value.assets) {
    if (asset.assetType === 'content_url' && !asset.metadata?.kind) continue;
    if (
      asset.assetType === 'image_pid' &&
      props.assets.some(
        (other) => other.assetType === 'image' && other.assetKey === asset.assetKey && other.url,
      )
    )
      continue;
    // Older extraction treated status.pid as a URL-less image. It refers to
    // a parent status, so do not display a spurious expired-picture box.
    if (
      asset.assetType === 'image' &&
      !asset.url &&
      /^\d+$/u.test(asset.assetKey) &&
      props.assets.some((other) => other.assetType === 'weibo_status')
    )
      continue;
    if (
      asset.assetType === 'image' &&
      asset.url &&
      presentation.value.assets.some(
        (other) =>
          other !== asset &&
          (other.assetType === 'video' || other.metadata?.kind === 'card') &&
          other.metadata?.thumbnailUrl === asset.url,
      )
    )
      continue;

    let displayUrl: string = resolvedAssetUrl(
      { ...asset, url: asset.url || asset.metadata?.targetUrl },
      props.message,
    );
    // fid images always use the direct msget endpoint (original file) rather
    // than the stored asset.url, which may be a lower-resolution thumbnail
    // cached by refetchMissingFidMeta.
    if (asset.assetType === 'fid' && (!displayUrl || !fidIsFile(asset))) {
      displayUrl = fidDirectUrl(props.message.accountId, asset.assetKey);
    }
    const rawKey: string = asset.assetType === 'fid' ? asset.assetKey : displayUrl || asset.assetKey;
    const isMediaDedupe: boolean =
      !asset.metadata?.kind &&
      (asset.assetType === 'video' || asset.assetType === 'audio') &&
      Boolean(asset.url);
    const canonicalKey: string = isMediaDedupe ? canonicalMediaUrl(asset.url) || rawKey : rawKey;
    const dedupeKey: string = asset.metadata?.kind
      ? `${asset.metadata.kind}:${asset.metadata.targetUrl || asset.metadata.images?.[0] || rawKey}`
      : isMediaDedupe
        ? `${asset.assetType}:${canonicalKey}`
        : `${asset.assetType}:${rawKey}:${asset.title ?? ''}`;

    const isImage: boolean =
      asset.assetType === 'image' ||
      (asset.assetType === 'fid' &&
        !fidIsFile(asset) &&
        !fidIsVideo(asset) &&
        !fidIsAudio(asset) &&
        !fidIsUnknown(asset)) ||
      (asset.assetType !== 'fid' && isImageUrl(asset.url ?? ''));
    const isAmr: boolean =
      (asset.assetType === 'audio' || (asset.assetType === 'fid' && fidIsAudio(asset))) &&
      isAmrAsset(asset, asset.url ?? displayUrl);

    const item: ProcessedItem = {
      asset,
      displayUrl,
      playbackUrl: displayUrl,
      isImage,
      key: dedupeKey,
    };
    if (isAmr) item.playbackUrl = amrPlaybackUrl(item);

    const prevIdx: number | undefined = seenIndex.get(dedupeKey);
    if (prevIdx !== undefined) {
      if (isMediaDedupe) {
        result[prevIdx] = preferMediaItem(item, result[prevIdx])
          ? mergeMediaItem(item, result[prevIdx])
          : mergeMediaItem(result[prevIdx], item);
      }
      continue;
    }

    seenIndex.set(dedupeKey, result.length);
    result.push(item);
  }
  return result;
});

const fileItems = computed<ProcessedItem[]>(() =>
  processed.value.filter(
    (i) =>
      i.displayUrl &&
      (i.asset.assetType === 'file' ||
        (i.asset.assetType === 'fid' && (fidIsFile(i.asset) || fidIsUnknown(i.asset)))),
  ),
);

const videoItems = computed<ProcessedItem[]>(() =>
  processed.value.filter(
    (i) =>
      (i.displayUrl || i.asset.metadata?.videoPageUrl) &&
      (i.asset.assetType === 'video' ||
        (i.asset.assetType === 'fid' && fidIsVideo(i.asset)) ||
        (i.asset.assetType === 'audio' && VIDEO_EXT.test(i.asset.url ?? ''))),
  ),
);

const audioItems = computed<ProcessedItem[]>(() =>
  processed.value.filter(
    (i) =>
      i.displayUrl &&
      !videoItems.value.includes(i) &&
      (i.asset.assetType === 'audio' || (i.asset.assetType === 'fid' && fidIsAudio(i.asset))),
  ),
);

const urlItems = computed<ProcessedItem[]>(() =>
  processed.value.filter(
    (i) => !isSpecial(i) && (i.asset.assetType === 'url' || i.asset.assetType === 'scheme'),
  ),
);

const linkCard = computed<{
  thumbnail: ProcessedItem;
  primaryLink: ProcessedItem;
  extraLinks: ProcessedItem[];
} | null>(() => {
  const imgs: ProcessedItem[] = urlItems.value.filter((i) => i.isImage);
  const links: ProcessedItem[] = urlItems.value.filter((i) => !i.isImage);
  if (imgs.length === 1 && links.length >= 1) {
    return { thumbnail: imgs[0], primaryLink: links[0], extraLinks: links.slice(1) };
  }
  return null;
});

const standaloneItems = computed<ProcessedItem[]>(() => {
  const excludeKeys = new Set<string>([
    ...fileItems.value.map((i) => i.key),
    ...videoItems.value.map((i) => i.key),
    ...audioItems.value.map((i) => i.key),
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

const specialItems = computed<ProcessedItem[]>(() => standaloneItems.value.filter(isSpecial));

const regularItems = computed<ProcessedItem[]>(() =>
  standaloneItems.value.filter((item) => !isSpecial(item)),
);

// ---- video player ----
const SEEK_SECONDS = 5 satisfies number;
const VOLUME_STEP = 0.1 satisfies number;

function onVideoKeydown(event: KeyboardEvent): void {
  const video = event.target as HTMLVideoElement | null;
  if (!video || video.tagName !== 'VIDEO') return;

  if (event.key === ' ' || event.code === 'Space') {
    event.preventDefault();
    if (video.paused) {
      video.play().catch(() => undefined);
    } else {
      video.pause();
    }
    return;
  }

  if (event.key === 'ArrowLeft') {
    event.preventDefault();
    video.currentTime = Math.max(0, video.currentTime - SEEK_SECONDS);
    return;
  }

  if (event.key === 'ArrowRight') {
    event.preventDefault();
    video.currentTime = Math.min(video.duration || Infinity, video.currentTime + SEEK_SECONDS);
    return;
  }

  if (event.key === 'ArrowUp') {
    event.preventDefault();
    video.volume = Math.min(1, video.volume + VOLUME_STEP);
    return;
  }

  if (event.key === 'ArrowDown') {
    event.preventDefault();
    video.volume = Math.max(0, video.volume - VOLUME_STEP);
    return;
  }
}
</script>

<template>
  <div
    v-if="
      presentation.share ||
      audioItems.length ||
      videoItems.length ||
      fileItems.length ||
      linkCard ||
      standaloneItems.length
    "
    class="assets"
  >
    <WeiboShareCard v-for="share in shares" :key="share.url" :share="share" :account-id="message.accountId">
      <AssetRenderer v-if="share.images.length" :message="message" :assets="share.images" />
      <template #quote-media="{ images }"><AssetRenderer :message="message" :assets="images" /></template>
    </WeiboShareCard>
    <!-- Audio / voice message -->
    <div v-for="item in audioItems" :key="item.key" class="audio-player-wrap">
      <audio
        class="audio-player"
        :src="item.playbackUrl"
        controls
        preload="metadata"
        @error="failedAudioKeys = new Set(failedAudioKeys).add(item.key)"
      >
        {{ $t('viewer.audioUnsupported') }}
      </audio>
      <div v-if="failedAudioKeys.has(item.key)" class="video-hint video-hint-error">
        {{ $t('viewer.audioUnavailable') }}
      </div>
      <div class="media-meta">
        <span
          >{{
            item.asset.title === WEIBO_AUDIO_FID_MARKER
              ? $t('viewer.messageTypeAudio')
              : item.asset.title || $t('viewer.messageTypeAudio')
          }}
          {{ durationLabel(item.asset) }}</span
        >
        <span class="media-actions">
          <a :href="assetOpenUrl(item)" target="_blank" rel="noreferrer">{{ $t('viewer.openOriginal') }}</a>
          <a :href="assetDownloadUrl(item)" :download="fidFilename(item.asset)" rel="noreferrer">{{
            $t('viewer.downloadOriginal')
          }}</a>
        </span>
      </div>
    </div>

    <!-- Video player -->
    <div v-for="item in videoItems" :key="item.key" class="video-player-wrap">
      <div
        v-if="!activatedVideos.has(item.key)"
        class="video-placeholder"
        :class="{
          'video-link-placeholder': item.asset.metadata?.videoPageUrl && !item.asset.metadata?.thumbnailUrl,
        }"
        role="button"
        :tabindex="resolvingVideos.has(item.key) ? -1 : 0"
        :aria-label="$t('viewer.playVideo')"
        :aria-busy="resolvingVideos.has(item.key) || undefined"
        :aria-disabled="resolvingVideos.has(item.key)"
        @click="activateVideo(item)"
        @keydown.enter.prevent="activateVideo(item)"
        @keydown.space.prevent="activateVideo(item)"
      >
        <img
          v-if="safeAssetLink(item.asset.metadata?.thumbnailUrl, false)"
          class="video-poster"
          :src="proxiedAssetUrl(message.accountId, item.asset.metadata!.thumbnailUrl!)"
          alt=""
          loading="lazy"
        />
        <svg class="video-play-icon" viewBox="0 0 24 24" width="48" height="48">
          <circle cx="12" cy="12" r="11" fill="rgba(0,0,0,0.6)" />
          <path d="M9 7 L18 12 L9 17 Z" fill="#fff" />
        </svg>
        <span class="video-placeholder-text">{{
          resolvingVideos.has(item.key)
            ? $t('viewer.videoLoading')
            : videoTitle(item) || $t('viewer.playVideo')
        }}</span>
      </div>
      <video
        v-else
        class="video-player"
        :src="videoSource(item)"
        :poster="
          resolvedVideos.get(item.key)?.thumbnailUrl
            ? proxiedAssetUrl(message.accountId, resolvedVideos.get(item.key)!.thumbnailUrl!)
            : undefined
        "
        controls
        autoplay
        preload="auto"
        playsinline
        tabindex="0"
        @canplay="onVideoCanPlay(item.key)"
        @error="onVideoError(item.key)"
        @keydown="onVideoKeydown"
      >
        {{ $t('viewer.videoUnsupported') }}
      </video>
      <div class="video-meta">
        <div class="video-filename">
          {{ videoTitle(item) || $t('viewer.messageTypeVideo') }}
          {{ durationLabel(item.asset, resolvedVideos.get(item.key)?.durationSeconds) }}
        </div>
        <div class="video-actions">
          <a class="video-action" :href="assetOpenUrl(item)" target="_blank" rel="noreferrer">{{
            $t(item.asset.metadata?.videoPageUrl ? 'viewer.openOriginalVideo' : 'viewer.openOriginal')
          }}</a>
          <a
            v-if="videoSource(item)"
            class="video-action"
            :href="assetDownloadUrl(item)"
            :download="fidFilename(item.asset)"
            rel="noreferrer"
            >{{ $t('viewer.downloadOriginal') }}</a
          >
        </div>
        <div v-if="failedVideoKeys.has(item.key)" class="video-hint video-hint-error">
          {{ $t('viewer.unsupportedVideoCodec') }}
        </div>
        <div v-if="videoResolveErrors.has(item.key)" class="video-hint video-hint-error" role="status">
          {{ $t('viewer.videoLoadFailed') }}
        </div>
      </div>
    </div>

    <a
      v-for="item in fileItems"
      :key="item.key"
      class="asset file-card"
      :href="assetDownloadUrl(item)"
      :download="fidFilename(item.asset)"
      rel="noreferrer"
    >
      <span class="file-ext">{{ fileExt(fidFilename(item.asset)) }}</span>
      <span class="file-name"
        >{{ fidFilename(item.asset) }}
        <small v-if="sizeLabel(item.asset)">{{ sizeLabel(item.asset) }}</small></span
      >
      <svg
        class="file-download-icon"
        viewBox="0 0 16 16"
        width="14"
        height="14"
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M8 2.5v8" />
        <path d="m4.75 7.75 3.25 3.25 3.25-3.25" />
        <path d="M2.5 13h11" />
      </svg>
    </a>

    <RichAssetCard
      v-for="item in specialItems"
      :key="item.key"
      :asset="item.asset"
      :account-id="message.accountId"
    >
      <AssetRenderer
        v-if="metadataMedia(item.asset).length"
        :message="message"
        :assets="metadataMedia(item.asset)"
      />
    </RichAssetCard>

    <a
      v-if="linkCard"
      class="asset link-card"
      :href="linkCard.primaryLink.displayUrl"
      target="_blank"
      rel="noreferrer"
    >
      <img class="link-thumbnail" loading="lazy" :src="linkCard.thumbnail.displayUrl" alt="" />
      <div class="link-info">
        <template v-if="linkCard.primaryLink.asset.title">
          <span class="link-title">{{ linkCard.primaryLink.asset.title }}</span>
          <span class="link-url">{{ friendlyUrl(linkCard.primaryLink.displayUrl) }}</span>
        </template>
        <span v-else class="link-url link-url-only">{{ friendlyUrl(linkCard.primaryLink.displayUrl) }}</span>
      </div>
    </a>

    <template v-for="item in regularItems" :key="item.key">
      <span
        v-if="item.isImage"
        class="asset asset-image-wrap"
        :class="{
          'is-long-image': imageShapes.get(item.key) === 'tall' || imageShapes.get(item.key) === 'wide',
        }"
        :role="
          !item.displayUrl || failedKeys.has(item.key) || reloadingKeys.has(item.key) ? 'group' : 'button'
        "
        :tabindex="
          !item.displayUrl || failedKeys.has(item.key) || reloadingKeys.has(item.key) ? undefined : 0
        "
        :aria-label="item.asset.title ?? item.asset.assetKey"
        :aria-busy="reloadingKeys.has(item.key) || undefined"
        @click="item.displayUrl && !failedKeys.has(item.key) && openLightbox(imageSource(item))"
        @keydown.enter.prevent="
          item.displayUrl && !failedKeys.has(item.key) && openLightbox(imageSource(item))
        "
        @keydown.space.prevent="
          item.displayUrl && !failedKeys.has(item.key) && openLightbox(imageSource(item))
        "
      >
        <span v-if="!item.displayUrl || failedKeys.has(item.key)" class="asset-missing">
          <span role="status">{{
            $t(reloadingKeys.has(item.key) ? 'viewer.imageReloading' : 'viewer.imageExpired')
          }}</span>
          <button
            v-if="item.displayUrl"
            type="button"
            class="image-retry-button"
            :disabled="reloadingKeys.has(item.key)"
            @click.stop="reloadImage(item)"
            @keydown.enter.stop
            @keydown.space.stop
          >
            {{ $t('viewer.reloadImage') }}
          </button>
        </span>
        <img
          v-if="item.displayUrl && (!failedKeys.has(item.key) || reloadingKeys.has(item.key))"
          :key="imageRetryTokens.get(item.key) ?? 0"
          class="asset-image"
          :class="{ 'image-reloading': reloadingKeys.has(item.key) }"
          :loading="imageRetryTokens.has(item.key) ? 'eager' : 'lazy'"
          :src="imageSource(item)"
          :alt="item.asset.title ?? item.asset.assetKey"
          @load="onImageLoad(item.key, $event)"
          @error="onImageError(item.key)"
        />
        <span
          v-if="
            !failedKeys.has(item.key) && imageShapes.get(item.key) !== 'regular' && imageShapes.has(item.key)
          "
          class="long-image-label"
          aria-hidden="true"
        >
          {{ $t(imageShapes.get(item.key) === 'tall' ? 'viewer.longImage' : 'viewer.wideImage') }}
        </span>
      </span>
      <a v-else class="asset" :href="item.displayUrl" target="_blank" rel="noreferrer">{{
        item.asset.title ?? item.asset.url
      }}</a>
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
  width: auto;
  height: auto;
  max-width: min(400px, 100%);
  max-height: min(280px, 50dvh);
  border: 1px solid var(--color-line);
  border-radius: 8px;
  object-fit: contain;
  transition: border-color 140ms ease;
}

.asset-image:hover {
  border-color: var(--color-line);
}

/* Keep the label below narrow previews so it never covers image content. */
.long-image-label {
  display: block;
  width: max-content;
  margin-top: 4px;
  padding: 3px 7px;
  border-radius: 4px;
  color: var(--color-muted);
  background: var(--color-wash);
  font-size: 11px;
  pointer-events: none;
}

.asset-missing {
  display: inline-flex;
  flex-direction: column;
  gap: 8px;
  align-items: center;
  justify-content: center;
  min-width: 120px;
  min-height: 90px;
  max-width: 100%;
  padding: 12px 16px;
  border: 1px dashed var(--color-line);
  border-radius: 8px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-size: 12px;
}

.image-reloading {
  display: none;
}
.image-retry-button {
  padding: 4px 10px;
  border: 1px solid var(--color-line);
  border-radius: 5px;
  background: var(--color-surface);
  color: var(--color-accent);
  font-size: 12px;
  cursor: pointer;
}
.image-retry-button:disabled {
  cursor: wait;
  opacity: 0.6;
}
.image-retry-button:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}

/* File download card */
.file-card {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 13px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-surface);
  box-shadow: var(--shadow-card);
  color: inherit;
  text-decoration: none;
  max-width: 340px;
  transition:
    border-color 140ms ease,
    background-color 140ms ease;
}

.file-card:hover {
  border-color: var(--color-accent);
  background: var(--color-wash);
}

.file-ext {
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-family: var(--font-family-mono);
  font-size: 10px;
  font-weight: 700;
  padding: 4px 7px;
  border-radius: 6px;
  letter-spacing: 0.03em;
  flex-shrink: 0;
}

.file-name {
  min-width: 0;
  flex: 1;
  display: grid;
  gap: 2px;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-name small {
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 400;
}

.file-download-icon {
  color: var(--color-muted);
  flex-shrink: 0;
  transition: color 140ms ease;
}

.file-card:hover .file-download-icon {
  color: var(--color-accent);
}

/* Link preview card */
.link-card {
  display: flex;
  align-items: stretch;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-surface);
  box-shadow: var(--shadow-card);
  overflow: hidden;
  max-width: 340px;
  text-decoration: none;
  color: inherit;
  transition: border-color 140ms ease;
}

.link-card:hover {
  border-color: var(--color-accent);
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
  color: var(--color-ink);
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

/* Video player */
.video-player-wrap {
  display: flex;
  flex-direction: column;
  max-width: 400px;
  width: 100%;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-surface);
  box-shadow: var(--shadow-card);
  overflow: hidden;
}

.video-player {
  display: block;
  width: 100%;
  max-width: 400px;
  max-height: 320px;
  border: 0;
  background: #000;
  outline: none;
}

.video-placeholder {
  position: relative;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  width: 100%;
  max-width: 400px;
  height: 200px;
  border: 0;
  background: #000;
  cursor: pointer;
  transition: background 0.15s;
}

.video-placeholder:hover .video-play-icon {
  transform: scale(1.06);
}

.video-placeholder:hover {
  background: #1a1a1a;
}

.video-link-placeholder {
  height: auto;
  min-height: 84px;
  padding: 12px;
  background: var(--color-wash);
}
.video-link-placeholder:hover {
  background: var(--color-accent-soft);
}

.video-play-icon {
  position: relative;
  filter: drop-shadow(0 2px 6px rgba(0, 0, 0, 0.45));
  transition: transform 140ms ease;
}

.video-placeholder-text {
  position: relative;
  color: var(--color-muted);
  font-size: 11px;
  max-width: 90%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.video-player:focus {
  box-shadow: inset 0 0 0 2px var(--color-accent);
}

.video-poster {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  opacity: 0.65;
}

.video-filename {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--color-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.video-meta {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 9px 12px;
  border-top: 1px solid var(--color-line);
  background: var(--color-wash);
}

.video-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.video-action {
  color: var(--color-accent);
  font-size: 11.5px;
  font-weight: 600;
  text-decoration: none;
}

.video-action:hover {
  text-decoration: underline;
  text-underline-offset: 2px;
}

.video-hint {
  color: var(--color-muted);
  font-size: 11px;
  line-height: 1.45;
}

.video-hint-error {
  color: var(--color-danger);
}

.audio-player-wrap {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(360px, 100%);
  padding: 10px 12px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-surface);
  box-shadow: var(--shadow-card);
}

.audio-player {
  width: 100%;
  height: 36px;
}

.media-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 7px;
  padding: 0 2px;
  color: var(--color-muted);
  font-size: 11.5px;
}

.media-actions {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 8px;
}

.media-actions a {
  color: var(--color-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}
</style>
