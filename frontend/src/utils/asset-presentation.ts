import type { Message } from '../types';
import { safeAssetLink } from './assets';
import { presentWeiboShare } from './weibo-share';

/** A card owns its explicit links and media; unrelated attachments remain visible. */
export function presentMessageAssets(
  message: Pick<Message, 'content' | 'assets'>,
): ReturnType<typeof presentWeiboShare> {
  const presentation: ReturnType<typeof presentWeiboShare> = presentWeiboShare(message);
  const links = new Set<string>();
  const media = new Set<string>();
  for (const asset of presentation.assets) {
    const metadata: typeof asset.metadata = asset.metadata;
    if (!metadata?.kind) continue;
    for (const value of [asset.url, metadata.targetUrl, ...(metadata.urlAliases ?? [])]) {
      const url: string = safeAssetLink(value);
      if (url) links.add(url);
    }
    for (const value of [
      metadata.thumbnailUrl,
      metadata.videoUrl,
      metadata.videoPageUrl,
      ...(metadata.images ?? []),
    ]) {
      const url: string = safeAssetLink(value, false);
      if (url) media.add(url);
    }
  }
  return {
    ...presentation,
    assets: presentation.assets.filter((asset) => {
      if (asset.metadata?.kind || !asset.url) return true;
      const url: string = safeAssetLink(asset.url);
      return !(
        (['url', 'scheme'].includes(asset.assetType) && (links.has(url) || media.has(url))) ||
        (['image', 'video', 'audio'].includes(asset.assetType) && media.has(url))
      );
    }),
    hideContent: presentation.hideContent || links.has(safeAssetLink(message.content?.trim())),
  };
}
