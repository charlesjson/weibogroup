<script setup lang="ts">
import { computed } from 'vue';
import { resolvedAssetUrl } from '../utils/assets';
import type { Asset, Message } from '../types';

const props = defineProps<{ message: Message; assets: Asset[] }>();

const usefulAssets = computed(() => {
  const seen = new Set<string>();
  const result: Array<{ asset: Asset; displayUrl: string; isImage: boolean; key: string }> = [];

  for (const asset of props.assets) {
    if (!asset.url) continue;
    if (asset.assetType === 'content_url') continue;
    if (asset.assetType === 'weibo_status' && !asset.title) continue;

    const displayUrl = resolvedAssetUrl(asset, props.message);
    const dedupeKey = `${asset.assetType}:${displayUrl}:${asset.title ?? ''}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const isImage =
      asset.assetType === 'image' ||
      asset.assetType === 'fid' ||
      /\.(gif|png|jpe?g|webp)(?:[?#].*)?$/i.test(asset.url);

    result.push({ asset, displayUrl, isImage, key: dedupeKey });
  }
  return result;
});
</script>

<template>
  <div v-if="usefulAssets.length" class="assets">
    <a
      v-for="item in usefulAssets"
      :key="item.key"
      class="asset"
      :href="item.displayUrl"
      target="_blank"
      rel="noreferrer"
    >
      <img
        v-if="item.isImage"
        class="asset-image"
        loading="lazy"
        :src="item.displayUrl"
        :alt="item.asset.title ?? item.asset.assetKey"
      />
      <template v-else>{{ item.asset.title ?? item.asset.url }}</template>
    </a>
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
</style>
